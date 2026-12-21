// Run Google's Antigravity CLI (`agy`) headless, with its file, command and URL tools denied by
// permission rules and only the leanify MCP server allowed.

import * as fs from "fs";
import * as path from "path";
import { AntigravityConfig } from "../../config";
import { AgentRun, describeCall, short } from "./common";
import { CliBackendOptions, DEFAULT_TOOLS, firstLine, leanifyMcpServer, runCliProcess } from "./cliProcess";

export interface AntigravityOptions extends CliBackendOptions {
  cfg: AntigravityConfig;
}

/**
 * Settings for this run only (`--settings`; never saved to the user's settings.json). Deny rules win
 * over every mode and over the user's own allow rules. Anything not listed (another MCP server, say)
 * needs an approval that a headless run cannot give, so it is refused.
 */
export const ANTIGRAVITY_SETTINGS = {
  agentMode: "",
  toolPermission: "request-review",
  allowNonWorkspaceAccess: false,
  permissions: {
    allow: ["mcp(leanify/lean_check)", "mcp(leanify/submit)"],
    deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)"],
  },
};

/** `ANTIGRAVITY_SETTINGS` with the allow list for the given leanify tools. */
export function antigravitySettings(tools: string[] = DEFAULT_TOOLS) {
  return { ...ANTIGRAVITY_SETTINGS, permissions: { ...ANTIGRAVITY_SETTINGS.permissions, allow: tools.map((t) => `mcp(leanify/${t})`) } };
}

const AUTH_RE = /authentication required|not authenticated|unauthenticated|\b401\b/i;

export function runAntigravity(o: AntigravityOptions): Promise<AgentRun> {
  fs.writeFileSync(path.join(o.jobDir, "task.md"), o.task, "utf8");
  fs.writeFileSync(path.join(o.jobDir, "system.md"), o.systemPrompt, "utf8");

  // The job directory is the workspace, so this is the workspace MCP config. The tools are loaded
  // eagerly: lazy loading has the model read their schemas from disk, which the rules above deny.
  const agentsDir = path.join(o.jobDir, ".agents");
  fs.mkdirSync(agentsDir, { recursive: true });
  const mcpConfig = {
    mcpServers: {
      leanify: {
        ...leanifyMcpServer(o.nodeExecutable, o.mcpServerScript, o.jobDir),
        timeoutSeconds: Math.ceil(o.toolTimeoutMs / 1000),
        enabledTools: o.tools ?? DEFAULT_TOOLS,
        tools: Object.fromEntries((o.tools ?? DEFAULT_TOOLS).map((t) => [t, { eager: true }])),
      },
    },
  };
  fs.writeFileSync(path.join(agentsDir, "mcp_config.json"), JSON.stringify(mcpConfig, null, 2), "utf8");
  const settingsPath = path.join(o.jobDir, "agy-settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify(antigravitySettings(o.tools), null, 2), "utf8");

  const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--settings", settingsPath, "--disable-slash-commands"];
  if (o.cfg.model) args.push("--model", o.cfg.model);
  if (o.cfg.effort) args.push("--effort", o.cfg.effort);

  // `agy` has no system-prompt option, so the instructions lead the one user message.
  const prompt = `${o.systemPrompt.trim()}\n\n---\n\n${o.task}`;
  const stdin = JSON.stringify({ event: "user", message: { content: prompt } }) + "\n";

  let result: AgentRun = { ok: false, finalText: "" };
  let turns = 0;
  let text = "";
  const onEvent = (ev: any) => {
    const s = ev.step_update;
    if (ev.event === "init") {
      o.log(`Antigravity started (model ${ev.init?.model ?? "default"})`);
    } else if (ev.event === "step_update" && s?.step_type === "tool") {
      const name = String(s.tool_name ?? s.tool_info?.name ?? "").replace(/^mcp_leanify_/, "");
      if (s.state === "ACTIVE") o.log(describeCall(name, s.tool_info?.parameters));
      else if (s.tool_info?.error) o.log(firstLine(`error: ${s.tool_info.error.message ?? s.tool_info.error.type}`));
      else o.log(firstLine(s.tool_info?.output ?? ""));
    } else if (ev.event === "step_update" && s?.step_type === "agent_response") {
      text += s.text_delta ?? "";
      if (s.state === "DONE") {
        turns++;
        if (text.trim()) o.log(`Antigravity: ${short(text, 300)}`);
        text = "";
      }
    } else if (ev.event === "result") {
      const r = ev.result ?? {};
      const ok = r.status === "SUCCESS";
      const u = r.usage;
      result = {
        ok, turns, finalText: String(r.response ?? ""),
        tokens: u ? { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_tokens } : undefined,
        error: ok ? undefined : String(r.error || `Antigravity ended with status ${r.status}`),
      };
    }
  };

  return runCliProcess({
    name: "Antigravity", executable: o.cfg.executable, setting: "leanify.antigravity.executable", args, jobDir: o.jobDir, stdin, stderrFile: "agy-stderr.txt",
    timeoutMinutes: o.timeoutMinutes, log: o.log, signal: o.signal, onEvent,
    result: (stderr) => {
      if (!result.ok && !result.error) result = { ...result, error: short(stderr, 500) || "Antigravity ended without a result" };
      return { ...result, authFailed: !result.ok && AUTH_RE.test(`${result.error} ${stderr}`) };
    },
  });
}
