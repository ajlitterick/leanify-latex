// Run the OpenAI Codex CLI headless (`codex exec --json`), with its command, file, web and agent tools
// switched off and only the leanify MCP server configured.

import * as fs from "fs";
import * as path from "path";
import { CodexConfig } from "../../config";
import { AgentRun, describeCall, short } from "./common";
import { CliBackendOptions, DEFAULT_TOOLS, firstLine, leanifyMcpServer, runCliProcess } from "./cliProcess";

export interface CodexOptions extends CliBackendOptions {
  cfg: CodexConfig;
}

/** Built-in tool families the model must not have. */
const DISABLED_FEATURES = [
  "shell_tool", "apps", "plugins", "multi_agent", "view_image", "image_generation", "browser_use", "computer_use", "goals",
];

// TOML basic strings take the same escapes as JSON strings.
const toml = (v: string | string[]) => JSON.stringify(v);
const tomlTable = (t: Record<string, string>) => `{${Object.entries(t).map(([k, v]) => `${k}=${toml(v)}`).join(",")}}`;

export function codexArgs(o: Pick<CodexOptions, "cfg" | "jobDir" | "mcpServerScript" | "nodeExecutable" | "toolTimeoutMs" | "tools">, sysPath: string): string[] {
  const mcp = leanifyMcpServer(o.nodeExecutable, o.mcpServerScript, o.jobDir);
  const overrides = [
    // Our system prompt replaces Codex's coding-agent instructions.
    `model_instructions_file=${toml(sysPath)}`,
    `web_search="disabled"`,
    `approval_policy="never"`,
    `skills.bundled.enabled=false`,
    `mcp_servers.leanify.command=${toml(mcp.command)}`,
    `mcp_servers.leanify.args=${toml(mcp.args)}`,
    `mcp_servers.leanify.env=${tomlTable(mcp.env)}`,
    `mcp_servers.leanify.enabled_tools=${toml(o.tools ?? DEFAULT_TOOLS)}`,
    // Without this, `codex exec` rejects MCP calls, since nobody is there to approve them.
    `mcp_servers.leanify.default_tools_approval_mode="approve"`,
    `mcp_servers.leanify.tool_timeout_sec=${Math.ceil(o.toolTimeoutMs / 1000)}`,
    `mcp_servers.leanify.startup_timeout_sec=60`,
  ];
  if (o.cfg.reasoningEffort) overrides.push(`model_reasoning_effort=${toml(o.cfg.reasoningEffort)}`);

  const args = [
    "exec", "--json", "--skip-git-repo-check", "--ephemeral",
    // The user's config.toml may define other MCP servers and looser permissions; the login is still used.
    "--ignore-user-config", "--ignore-rules",
    "--sandbox", "read-only",
    "-C", o.jobDir,
  ];
  for (const f of DISABLED_FEATURES) args.push("--disable", f);
  for (const c of overrides) args.push("-c", c);
  if (o.cfg.model) args.push("--model", o.cfg.model);
  args.push("-"); // the task comes on stdin
  return args;
}

const AUTH_RE = /\b401\b|unauthorized|not logged in|codex login|authentication/i;

/** Text of an MCP tool result as Codex reports it. */
function resultText(item: any): string {
  if (item?.error) return `error: ${item.error.message ?? JSON.stringify(item.error)}`;
  const c = item?.result?.content;
  return Array.isArray(c) ? c.map((x: any) => x?.text ?? "").join("") : "";
}

export function runCodex(o: CodexOptions): Promise<AgentRun> {
  fs.writeFileSync(path.join(o.jobDir, "task.md"), o.task, "utf8");
  const sysPath = path.join(o.jobDir, "system.md");
  fs.writeFileSync(sysPath, o.systemPrompt, "utf8");

  const tokens = { input: 0, output: 0, cacheRead: 0 };
  let finalText = "";
  let turns = 0;
  let completed = false;
  let error: string | undefined;

  const onEvent = (ev: any) => {
    const item = ev.item;
    if (ev.type === "thread.started") {
      o.log(`Codex started${o.cfg.model ? ` (model ${o.cfg.model})` : ""}`);
    } else if (ev.type === "item.started" && item?.type === "mcp_tool_call") {
      o.log(describeCall(String(item.tool), item.arguments));
    } else if (ev.type === "item.completed" && item?.type === "mcp_tool_call") {
      o.log(firstLine(resultText(item)));
    } else if (ev.type === "item.completed" && item?.type === "agent_message") {
      finalText = String(item.text ?? "");
      turns++;
      if (finalText.trim()) o.log(`Codex: ${short(finalText, 300)}`);
    } else if (ev.type === "item.completed" && item?.type === "error") {
      o.log(`Codex: ${short(String(item.message ?? ""), 300)}`); // warnings, e.g. an unknown model name
    } else if (ev.type === "turn.completed") {
      completed = true;
      const u = ev.usage ?? {};
      // Codex counts cached tokens inside input_tokens; report them separately, as the other backends do.
      const cached = u.cached_input_tokens ?? 0;
      tokens.input += Math.max(0, (u.input_tokens ?? 0) - cached);
      tokens.cacheRead += cached;
      tokens.output += u.output_tokens ?? 0;
    } else if (ev.type === "turn.failed") {
      error = String(ev.error?.message ?? "the turn failed");
    } else if (ev.type === "error") {
      error = String(ev.message ?? "error");
      o.log(`Codex error: ${short(error, 300)}`);
    }
  };

  return runCliProcess({
    name: "Codex", executable: o.cfg.executable, setting: "leanify.codex.executable", args: codexArgs(o, sysPath), jobDir: o.jobDir, stdin: o.task, stderrFile: "codex-stderr.txt",
    timeoutMinutes: o.timeoutMinutes, log: o.log, signal: o.signal, onEvent,
    result: (stderr) => {
      const ok = completed && !error;
      const err = error ?? (ok ? undefined : short(stderr, 500) || "Codex ended without finishing its turn");
      return { ok, finalText, turns, tokens, error: err, authFailed: !ok && AUTH_RE.test(`${err} ${stderr}`) };
    },
  });
}
