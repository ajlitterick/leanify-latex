// OpenAI-compatible Chat Completions backend (OpenAI, OpenRouter, Gemini, DeepSeek, Mistral,
// Ollama, vLLM, LM Studio, ...): the same lean_check / submit loop via function calling.

import OpenAI from "openai";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import { OpenAIConfig, OPENAI_PRESETS } from "../../config";
import { TOOL_SPECS } from "../toolHost";
import { AgentRun, LoopOptions, MAX_NUDGES, NUDGE, describeCall, runController, short } from "./common";

export async function runOpenAI(cfg: OpenAIConfig, apiKey: string | undefined, o: LoopOptions): Promise<AgentRun> {
  const preset = OPENAI_PRESETS[cfg.preset];
  const baseURL = cfg.baseUrl || preset.baseUrl;
  const client = new OpenAI({
    apiKey: apiKey || "unused", // local servers (Ollama, vLLM) ignore it, but the SDK requires one
    baseURL,
    maxRetries: 4,
    timeout: 15 * 60 * 1000,
  });

  const tools: ChatCompletionTool[] = TOOL_SPECS.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.inputSchema },
  }));
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: o.systemPrompt },
    { role: "user", content: o.task },
  ];
  const tokens = { input: 0, output: 0 };
  const ctl = runController(o.signal, o.timeoutMinutes, o.log);
  let turns = 0, nudges = 0;
  let finalText = "";
  const result = (ok: boolean, error?: string, extra?: Partial<AgentRun>): AgentRun => ({ ok, error, finalText, turns, tokens, ...extra });

  o.log(`${preset.label}: ${cfg.model} at ${baseURL}`);
  try {
    while (!o.host.done) {
      if (turns >= o.maxTurns) return result(false, `stopped after ${o.maxTurns} model turns without a submission`);
      turns++;
      const resp = await client.chat.completions.create({
        model: cfg.model,
        messages,
        tools,
        tool_choice: "auto",
        ...(cfg.reasoningEffort ? { reasoning_effort: cfg.reasoningEffort as any } : {}),
        // OpenAI's own API wants max_completion_tokens; most compatible servers still use max_tokens.
        ...(cfg.maxTokens > 0 ? (cfg.preset === "openai" ? { max_completion_tokens: cfg.maxTokens } : { max_tokens: cfg.maxTokens }) : {}),
      }, { signal: ctl.signal });

      tokens.input += resp.usage?.prompt_tokens ?? 0;
      tokens.output += resp.usage?.completion_tokens ?? 0;
      const choice = resp.choices?.[0];
      if (!choice) return result(false, "the server returned no choices");
      const m = choice.message;
      if (m.content?.trim()) { finalText = m.content; o.log(`Model: ${short(m.content)}`); }
      if ((m as any).refusal) return result(false, `the model refused: ${short(String((m as any).refusal))}`);

      const calls = (m.tool_calls ?? []).filter((c) => c.type === "function");
      // Keep only portable fields; some servers reject unknown ones. `reasoning_content` is kept
      // because reasoning models (e.g. DeepSeek) need it passed back during tool use.
      const assistant: any = { role: "assistant", content: m.content ?? "" };
      if (calls.length) assistant.tool_calls = calls;
      if ((m as any).reasoning_content) assistant.reasoning_content = (m as any).reasoning_content;
      messages.push(assistant);

      if (choice.finish_reason === "length" && calls.length) return result(false, "a tool call was cut off by the token limit (raise leanify.openai.maxTokens)");
      if (!calls.length) {
        if (nudges++ >= MAX_NUDGES) return result(false, "the model stopped without calling submit");
        messages.push({ role: "user", content: NUDGE });
        continue;
      }

      const results = await Promise.all(calls.map(async (c) => {
        const fn = (c as any).function as { name: string; arguments: string };
        let input: unknown;
        try { input = JSON.parse(fn.arguments || "{}"); } catch {
          return { id: c.id, text: JSON.stringify({ INVALID_JSON: fn.arguments }) + "\nThe arguments were not valid JSON; call the tool again." };
        }
        o.log(describeCall(fn.name, input));
        const r = await o.host.call(fn.name, input);
        o.log(`   ${short(r.text.split("\n")[0], 200)}`);
        return { id: c.id, text: (r.isError ? "ERROR: " : "") + r.text };
      }));
      for (const r of results) messages.push({ role: "tool", tool_call_id: r.id, content: r.text });
    }
    return result(true);
  } catch (err) {
    if (ctl.timedOut) return result(false, "time limit reached");
    if (ctl.signal.aborted) return result(false, "cancelled");
    if (err instanceof OpenAI.AuthenticationError) return result(false, `${preset.label} authentication failed: check the API key ("Leanify: Choose model provider" or ${preset.keyEnv}).`, { authFailed: true });
    if (err instanceof OpenAI.NotFoundError) return result(false, `model or endpoint not found: ${cfg.model} at ${baseURL}`);
    if (err instanceof OpenAI.RateLimitError) return result(false, `rate limited by ${preset.label}; try again later`);
    if (err instanceof OpenAI.BadRequestError) return result(false, `${preset.label} rejected the request (does this model support tool calling?): ${err.message}`);
    if (err instanceof OpenAI.APIConnectionError) return result(false, `could not reach ${baseURL}: ${err.message}`);
    if (err instanceof OpenAI.APIError) return result(false, `${preset.label} API error ${err.status}: ${err.message}`);
    return result(false, String((err as Error)?.message ?? err));
  } finally {
    ctl.dispose();
  }
}
