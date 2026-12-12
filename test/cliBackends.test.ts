// The agent-CLI backends (Codex, Antigravity), driven by fake CLIs that replay a recorded event
// stream and record how they were called (no network, no Lean, no cost). POSIX only: the fakes are
// `#!/usr/bin/env node` scripts.

import { describe, it, expect, beforeEach } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { codexArgs, runCodex } from "../src/agent/backends/codex";
import { ANTIGRAVITY_SETTINGS, runAntigravity } from "../src/agent/backends/antigravity";
import { defaultConfig, describeAgent, mergeConfig, configProblem, OPENAI_PRESETS } from "../src/config";

let jobDir: string;
beforeEach(() => { jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "leanify-cli-test-")); });

/** A fake CLI: saves its argv and stdin to the cwd, prints `lines` as JSONL, writes `stderr`, exits with `code`. */
function fakeCli(lines: unknown[], opts: { code?: number; stderr?: string } = {}): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "leanify-fake-cli-")), "fake-cli");
  fs.writeFileSync(file, `#!/usr/bin/env node
const fs = require("fs");
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  fs.writeFileSync("called.json", JSON.stringify({ argv: process.argv.slice(2), stdin: input }));
  for (const l of ${JSON.stringify(lines)}) console.log(JSON.stringify(l));
  process.stderr.write(${JSON.stringify(opts.stderr ?? "")});
  process.exit(${opts.code ?? 0});
});
`, { mode: 0o755 });
  return file;
}
const called = () => JSON.parse(fs.readFileSync(path.join(jobDir, "called.json"), "utf8")) as { argv: string[]; stdin: string };

const base = (logs: string[]) => ({
  timeoutMinutes: 1, jobDir, systemPrompt: "SYSTEM PROMPT", task: "THE TASK", mcpServerScript: "/ext/dist/mcpServer.js",
  nodeExecutable: "/usr/bin/node", toolTimeoutMs: 780_000, log: (s: string) => logs.push(s),
});

describe.skipIf(process.platform === "win32")("Codex CLI backend", () => {
  // Shapes as printed by `codex exec --json` (codex-cli 0.177).
  const call = { id: "item_1", type: "mcp_tool_call", server: "leanify", tool: "lean_check", arguments: { code: "a\nb" }, result: null, error: null, status: "in_progress" };
  const stream = [
    { type: "thread.started", thread_id: "t1" },
    { type: "turn.started" },
    { type: "item.started", item: call },
    { type: "item.completed", item: { ...call, result: { content: [{ type: "text", text: "OK: no errors\nmore" }], structured_content: null }, status: "completed" } },
    { type: "item.completed", item: { id: "item_2", type: "agent_message", text: "Submitted." } },
    { type: "turn.completed", usage: { input_tokens: 200, cached_input_tokens: 80, output_tokens: 20, reasoning_output_tokens: 6 } },
  ];

  it("locks the CLI down to the leanify MCP server", () => {
    const args = codexArgs({ ...base([]), cfg: { executable: "codex", model: "gpt-x", reasoningEffort: "high" } }, "/job/system.md");
    const flagValues = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
    expect(args.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(args[args.length - 1]).toBe("-");
    expect(args).toContain("--ignore-user-config");
    expect(flagValues("--sandbox")).toEqual(["read-only"]);
    expect(flagValues("--model")).toEqual(["gpt-x"]);
    expect(flagValues("--disable")).toEqual(expect.arrayContaining(["shell_tool", "apps", "plugins", "multi_agent"]));
    const c = flagValues("-c");
    expect(c).toContain('web_search="disabled"');
    expect(c).toContain('model_instructions_file="/job/system.md"');
    expect(c).toContain('mcp_servers.leanify.command="/usr/bin/node"');
    expect(c).toContain('mcp_servers.leanify.args=["/ext/dist/mcpServer.js"]');
    expect(c).toContain(`mcp_servers.leanify.env={LEANIFY_JOB=${JSON.stringify(jobDir)},ELECTRON_RUN_AS_NODE="1"}`);
    expect(c).toContain('mcp_servers.leanify.enabled_tools=["lean_check","submit"]');
    expect(c).toContain('mcp_servers.leanify.default_tools_approval_mode="approve"');
    expect(c).toContain("mcp_servers.leanify.tool_timeout_sec=780");
    expect(c).toContain('model_reasoning_effort="high"');
  });

  it("escapes Windows paths as TOML strings", () => {
    const args = codexArgs({ ...base([]), nodeExecutable: "C:\\Program Files\\node.exe", cfg: defaultConfig.codex }, "C:\\job\\system.md");
    expect(args).toContain('mcp_servers.leanify.command="C:\\\\Program Files\\\\node.exe"');
    expect(args).toContain('model_instructions_file="C:\\\\job\\\\system.md"');
    expect(args).not.toContain("--model");
  });

  it("reads the event stream: tool calls, final text and token usage", async () => {
    const logs: string[] = [];
    const run = await runCodex({ ...base(logs), cfg: { ...defaultConfig.codex, executable: fakeCli(stream) } });
    expect(run).toMatchObject({ ok: true, finalText: "Submitted.", turns: 1, tokens: { input: 120, cacheRead: 80, output: 20 } });
    expect(run.error).toBeUndefined();
    expect(called().stdin).toBe("THE TASK");
    expect(fs.readFileSync(path.join(jobDir, "system.md"), "utf8")).toBe("SYSTEM PROMPT");
    expect(logs).toContain("-> lean_check (2 lines)");
    expect(logs).toContain("   OK: no errors");
    expect(fs.readFileSync(path.join(jobDir, "transcript.jsonl"), "utf8").trim().split("\n")).toHaveLength(stream.length);
  });

  it("reports a failed turn, and flags a missing login", async () => {
    const failed = await runCodex({ ...base([]), cfg: { ...defaultConfig.codex, executable: fakeCli([{ type: "thread.started" }, { type: "turn.failed", error: { message: "usage limit reached" } }], { code: 1 }) } });
    expect(failed).toMatchObject({ ok: false, error: "usage limit reached", authFailed: false });

    const auth = await runCodex({ ...base([]), cfg: { ...defaultConfig.codex, executable: fakeCli([{ type: "error", message: "unexpected status 401 Unauthorized" }], { code: 1 }) } });
    expect(auth).toMatchObject({ ok: false, authFailed: true });

    const silent = await runCodex({ ...base([]), cfg: { ...defaultConfig.codex, executable: fakeCli([], { code: 1, stderr: "Not logged in. Run codex login." }) } });
    expect(silent).toMatchObject({ ok: false, authFailed: true });
    expect(silent.error).toMatch(/Not logged in/);
    expect(fs.readFileSync(path.join(jobDir, "codex-stderr.txt"), "utf8")).toMatch(/Not logged in/);
  });

  it("reports a CLI that is not installed", async () => {
    const run = await runCodex({ ...base([]), cfg: { ...defaultConfig.codex, executable: path.join(jobDir, "no-such-codex") } });
    expect(run.ok).toBe(false);
    expect(run.error).toMatch(/ENOENT/);
  });
});

describe.skipIf(process.platform === "win32")("Antigravity CLI backend", () => {
  // Shapes as printed by `agy --output-format stream-json` (agy 1.5.27).
  const step = (s: object) => ({ event: "step_update", step_update: { conversation_id: "c1", ...s } });
  const tool = (name: string, parameters: object, rest: object) => ({ step_type: "tool", tool_name: name, tool_info: { name, parameters, ...rest } });
  const stream = [
    { event: "init", conversation_id: "c1", init: { model: "gemini-4-neon-high", cwd: "/job", tools: [], permission_mode: "request-review" } },
    step({ step_index: 0, state: "DONE", step_type: "user_input" }),
    step({ step_index: 1, state: "ACTIVE", ...tool("mcp_leanify_lean_check", { code: "x" }, {}) }),
    step({ step_index: 1, state: "DONE", ...tool("mcp_leanify_lean_check", { code: "x" }, { output: "error: unknown identifier\nline 2" }) }),
    step({ step_index: 2, state: "ACTIVE", ...tool("run_command", { CommandLine: "ls" }, {}) }),
    step({ step_index: 2, state: "ERROR", ...tool("run_command", { CommandLine: "ls" }, { error: { type: "TOOL_ERROR", message: "Permission denied for unsandboxed(ls)." } }) }),
    step({ step_index: 3, state: "ACTIVE", ...tool("mcp_leanify_submit", { verdict: "certified" }, {}) }),
    step({ step_index: 3, state: "DONE", ...tool("mcp_leanify_submit", { verdict: "certified" }, { output: "Accepted." }) }),
    step({ step_index: 4, state: "ACTIVE", step_type: "agent_response", text_delta: "All " }),
    step({ step_index: 4, state: "DONE", step_type: "agent_response", text_delta: "done." }),
    { event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "All done.", num_turns: 1, usage: { input_tokens: 300, output_tokens: 50, thinking_tokens: 20, cache_read_tokens: 100, total_tokens: 350 } } },
  ];

  it("writes the lock-down files, sends one stream-json message and reads the result", async () => {
    const logs: string[] = [];
    const run = await runAntigravity({ ...base(logs), cfg: { executable: fakeCli(stream), model: "gemini-4-neon-high", effort: "high" } });
    expect(run).toMatchObject({ ok: true, finalText: "All done.", turns: 1, authFailed: false, tokens: { input: 300, output: 50, cacheRead: 100 } });

    const { argv, stdin } = called();
    const settingsPath = path.join(jobDir, "agy-settings.json");
    expect(argv).toEqual(["--input-format", "stream-json", "--output-format", "stream-json", "--settings", settingsPath, "--disable-slash-commands", "--model", "gemini-4-neon-high", "--effort", "high"]);
    const msg = JSON.parse(stdin);
    expect(msg.event).toBe("user");
    expect(msg.message.content).toMatch(/^SYSTEM PROMPT\n\n---\n\nTHE TASK$/);
    expect(stdin.endsWith("\n")).toBe(true);

    const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    expect(settings).toEqual(ANTIGRAVITY_SETTINGS);
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(["command(*)", "read_file(*)", "write_file(*)", "read_url(*)"]));
    expect(settings.permissions.allow).toEqual(["mcp(leanify/lean_check)", "mcp(leanify/submit)"]);
    expect(settings.toolPermission).toBe("request-review");

    const mcp = JSON.parse(fs.readFileSync(path.join(jobDir, ".agents", "mcp_config.json"), "utf8")).mcpServers.leanify;
    expect(mcp).toMatchObject({
      command: "/usr/bin/node", args: ["/ext/dist/mcpServer.js"], env: { LEANIFY_JOB: jobDir }, timeoutSeconds: 780,
      enabledTools: ["lean_check", "submit"], tools: { lean_check: { eager: true }, submit: { eager: true } },
    });

    expect(logs).toContain("Antigravity started (model gemini-4-neon-high)");
    expect(logs).toContain("-> lean_check (1 lines)");
    expect(logs).toContain("   error: unknown identifier");
    expect(logs).toContain("   error: Permission denied for unsandboxed(ls).");
    expect(logs).toContain("-> submit (certified)");
    expect(logs).toContain("Antigravity: All done.");
  });

  it("reports an error result, and flags a missing login", async () => {
    const bad = await runAntigravity({ ...base([]), cfg: { ...defaultConfig.antigravity, executable: fakeCli([{ event: "result", result: { status: "ERROR", response: "", error: "invalid model selection" } }], { code: 1 }) } });
    expect(bad).toMatchObject({ ok: false, error: "invalid model selection", authFailed: false });
    expect(called().argv).not.toContain("--model");

    const auth = await runAntigravity({ ...base([]), cfg: { ...defaultConfig.antigravity, executable: fakeCli([], { code: 1, stderr: "authentication required" }) } });
    expect(auth).toMatchObject({ ok: false, authFailed: true });
    expect(auth.error).toMatch(/authentication required/);
  });
});

describe("provider configuration", () => {
  it("accepts the CLI providers and their settings", () => {
    const cfg = mergeConfig({ agent: { provider: "codex" }, codex: { model: "gpt-x", reasoningEffort: "high", executable: "" }, antigravity: { model: 7 } });
    expect(cfg.agent.provider).toBe("codex");
    expect(cfg.codex).toEqual({ executable: "codex", model: "gpt-x", reasoningEffort: "high" });
    expect(cfg.antigravity).toEqual(defaultConfig.antigravity);
    expect(describeAgent(cfg)).toBe("Codex CLI (gpt-x, effort high)");
    expect(describeAgent(mergeConfig({ agent: { provider: "antigravity" } }))).toBe("Antigravity CLI");
    expect(mergeConfig({ agent: { provider: "bogus" } }).agent.provider).toBe("claude-code");
  });

  it("needs no key or model settings for the CLI providers, and no key for local presets", () => {
    const runner = { projectPath: "/p" };
    expect(configProblem(mergeConfig({ runner, agent: { provider: "codex" } }), {})).toBeUndefined();
    expect(configProblem(mergeConfig({ runner, agent: { provider: "antigravity" } }), {})).toBeUndefined();
    for (const preset of ["ollama", "lmstudio", "llamacpp", "vllm"] as const) {
      expect(OPENAI_PRESETS[preset].baseUrl).toMatch(/^http:\/\/localhost:\d+\/v1$/);
      expect(configProblem(mergeConfig({ runner, agent: { provider: "openai" }, openai: { preset, model: "m" } }), {})).toBeUndefined();
    }
    expect(configProblem(mergeConfig({ runner, agent: { provider: "openai" }, openai: { preset: "openai", model: "m" } }), {})?.area).toBe("provider");
  });
});
