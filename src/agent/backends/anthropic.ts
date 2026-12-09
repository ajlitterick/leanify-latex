// Anthropic Messages API backend: a streaming manual tool loop over lean_check / submit.
// A manual loop (rather than the SDK's beta tool runner) because the loop must stop as soon as
// a submission is accepted, nudge a model that ends its turn without submitting, and share the
// provider-neutral ToolHost with the other backends.

import Anthropic from "@anthropic-ai/sdk";
import { AnthropicConfig } from "../../config";
import { TOOL_SPECS } from "../toolHost";
import { AgentRun, LoopOptions, MAX_NUDGES, NUDGE, describeCall, runController, short } from "./common";
import { estimateAnthropicCost } from "./pricing";

export async function runAnthropic(cfg: AnthropicConfig, apiKey: string | undefined, o: LoopOptions): Promise<AgentRun> {
  // Credentials: an explicit key (VS Code secret storage / CLI env), otherwise the SDK's own
  // resolution (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or an `ant auth login` profile).
  const client = new Anthropic({
    ...(apiKey ? { apiKey } : {}),
    ...(cfg.baseUrl ? { baseURL: cfg.baseUrl } : {}),
    maxRetries: 4,
  });
  // Eager input streaming and server-side fallbacks are features of the real API; a custom
  // gateway may reject the fields, so leave them off there.
  const official = !cfg.baseUrl;

  const tools: Anthropic.Beta.BetaTool[] = TOOL_SPECS.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
    ...(official ? { eager_input_streaming: true } : {}),
  }));
  // Haiku 4.5 and older models predate adaptive thinking; unknown newer models try adaptive first
  // and fall back automatically if the API rejects thinking/output_config on turn 1.
  let useAdaptive = !/claude-(3|haiku-4|sonnet-4-[05]|sonnet-4-2025|opus-4-[015]|opus-4-2025)/.test(cfg.model);

  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: o.task }];
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const ctl = runController(o.signal, o.timeoutMinutes, o.log);
  let turns = 0, nudges = 0, transientRetries = 0;
  let finalText = "";
  const result = (ok: boolean, error?: string, extra?: Partial<AgentRun>): AgentRun => {
    const costUsd = estimateAnthropicCost(cfg.model, tokens);
    return { ok, error, finalText, turns, tokens, costUsd, costIsEstimate: costUsd !== undefined, ...extra };
  };

  o.log(`Anthropic API: ${cfg.model}, effort ${cfg.effort}${official && cfg.refusalFallback ? ", refusal fallback on" : ""}`);
  try {
    while (!o.host.done) {
      if (turns >= o.maxTurns) return result(false, `stopped after ${o.maxTurns} model turns without a submission`);
      turns++;
      const stream = client.beta.messages.stream({
        model: cfg.model,
        max_tokens: 64000,
        system: o.systemPrompt,
        tools,
        messages,
        ...(useAdaptive ? { thinking: { type: "adaptive" } as const, output_config: { effort: cfg.effort } } : {}),
        cache_control: { type: "ephemeral" }, // caches the growing conversation prefix turn to turn
        ...(official && cfg.refusalFallback ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      }, { signal: ctl.signal });

      let message: Anthropic.Beta.BetaMessage;
      try {
        message = await stream.finalMessage();
        transientRetries = 0;
      } catch (err) {
        if (!ctl.signal.aborted && useAdaptive && err instanceof Anthropic.BadRequestError &&
          /thinking|effort|output_config/i.test(err.message)) {
          useAdaptive = false;
          o.log(`model ${cfg.model} rejected adaptive thinking/effort; retrying without it`);
          turns--;
          continue;
        }
        // Typed API errors (auth, rate limit after SDK retries, bad request) are real failures.
        // Anything else is an unparseable eager-streamed tool input or a dropped connection:
        // re-issue the same turn a couple of times.
        if (ctl.signal.aborted || err instanceof Anthropic.APIError || transientRetries++ >= 2) throw err;
        o.log("stream interrupted or tool input unparseable; re-issuing the turn");
        turns--;
        continue;
      }

      const u = message.usage;
      tokens.input += u.input_tokens; tokens.output += u.output_tokens;
      tokens.cacheRead += u.cache_read_input_tokens ?? 0; tokens.cacheWrite += u.cache_creation_input_tokens ?? 0;
      for (const b of message.content) {
        if (b.type === "text" && b.text.trim()) { finalText = b.text; o.log(`Model: ${short(b.text)}`); }
        if (b.type === "fallback") o.log(`(${b.from.model} declined; continued on ${b.to.model})`);
      }

      if (message.stop_reason === "refusal") {
        const d = message.stop_details;
        return result(false, `the model declined to continue${d?.category ? ` (${d.category})` : ""}`);
      }
      // Append the full content unchanged (thinking and fallback blocks included): the history
      // must stay append-only for preserved thinking.
      messages.push({ role: "assistant", content: message.content });

      if (message.stop_reason === "pause_turn") continue;
      const calls = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      if (message.stop_reason === "max_tokens") {
        if (calls.length) return result(false, "a tool call was cut off at max_tokens");
        messages.push({ role: "user", content: "Your reply was cut off. Continue, and finish by calling `submit`." });
        continue;
      }
      if (!calls.length) {
        if (nudges++ >= MAX_NUDGES) return result(false, "the model stopped without calling submit");
        messages.push({ role: "user", content: NUDGE });
        continue;
      }

      // Run the calls concurrently; all results go back in ONE user message.
      const results = await Promise.all(calls.map(async (c): Promise<Anthropic.Beta.BetaToolResultBlockParam> => {
        o.log(describeCall(c.name, c.input));
        const r = await o.host.call(c.name, c.input);
        o.log(`   ${short(r.text.split("\n")[0], 200)}`);
        return { type: "tool_result", tool_use_id: c.id, content: r.text, is_error: r.isError };
      }));
      messages.push({ role: "user", content: results });
    }
    return result(true);
  } catch (err) {
    if (ctl.timedOut) return result(false, "time limit reached");
    if (ctl.signal.aborted) return result(false, "cancelled");
    if (err instanceof Anthropic.AuthenticationError)
      return result(false, "Anthropic authentication failed: set an API key (\"Leanify: Choose model provider\" or ANTHROPIC_API_KEY), or run `ant auth login`.", { authFailed: true });
    if (err instanceof Anthropic.NotFoundError) return result(false, `model not found: ${cfg.model}`);
    if (err instanceof Anthropic.RateLimitError) return result(false, "rate limited by the Anthropic API; try again later");
    if (err instanceof Anthropic.APIError) return result(false, `Anthropic API error ${err.status}: ${err.message}`);
    return result(false, String((err as Error)?.message ?? err));
  } finally {
    ctl.dispose();
  }
}
