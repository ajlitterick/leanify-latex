// Run the Claude Code CLI headless, with no built-in tools and only the leanify MCP server.

import * as fs from "fs";
import * as path from "path";
import { ClaudeCodeConfig } from "../../config";
import { AgentRun, short } from "./common";
import { CliBackendOptions, DEFAULT_TOOLS, firstLine, leanifyMcpServer, runCliProcess } from "./cliProcess";

export interface ClaudeCodeOptions extends CliBackendOptions {
  cfg: ClaudeCodeConfig;
}

export function runClaudeCode(o: ClaudeCodeOptions): Promise<AgentRun> {
  const mcpConfig = { mcpServers: { leanify: { type: "stdio", ...leanifyMcpServer(o.nodeExecutable, o.mcpServerScript, o.jobDir) } } };
  const mcpPath = path.join(o.jobDir, "mcp.json");
  fs.writeFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2), "utf8");
  fs.writeFileSync(path.join(o.jobDir, "task.md"), o.task, "utf8");
  const sysPath = path.join(o.jobDir, "system.md");
  fs.writeFileSync(sysPath, o.systemPrompt, "utf8");

  const args = [
    "-p",
    "--output-format", "stream-json", "--verbose",
    "--strict-mcp-config", "--mcp-config", mcpPath,
    "--tools", "",
    "--allowedTools", (o.tools ?? DEFAULT_TOOLS).map((t) => `mcp__leanify__${t}`).join(","),
    "--system-prompt-file", sysPath,
    "--no-session-persistence",
  ];
  if (o.cfg.model) args.push("--model", o.cfg.model);
  if (o.cfg.maxBudgetUsd > 0) args.push("--max-budget-usd", String(o.cfg.maxBudgetUsd));

  let result: AgentRun = { ok: false, finalText: "" };
  const onEvent = (ev: any) => {
    if (ev.type === "system" && ev.subtype === "init") {
      const st = (ev.mcp_servers ?? []).map((s: any) => `${s.name}:${s.status}`).join(", ");
      o.log(`Claude started (model ${ev.model ?? "?"}; MCP ${st || "none"})`);
      if ((ev.mcp_servers ?? []).some((s: any) => s.name === "leanify" && s.status !== "connected"))
        o.log("WARNING: leanify MCP server did not connect; see mcp.log in the job directory");
    } else if (ev.type === "assistant") {
      for (const c of ev.message?.content ?? []) {
        if (c.type === "text" && c.text?.trim()) o.log(`Claude: ${short(c.text, 300)}`);
        else if (c.type === "tool_use") {
          const nm = String(c.name).replace(/^mcp__leanify__/, "");
          o.log(nm === "lean_check" ? `-> lean_check (${String(c.input?.code ?? "").split("\n").length} lines)` : nm === "library_search" ? `-> library_search (${String(c.input?.query ?? "")})` : `-> ${nm} (${c.input?.verdict ?? ""})`);
        }
      }
    } else if (ev.type === "user") {
      for (const c of ev.message?.content ?? []) {
        if (c.type === "tool_result") {
          const t = Array.isArray(c.content) ? c.content.map((x: any) => x.text ?? "").join("") : String(c.content ?? "");
          o.log(firstLine(t));
        }
      }
    } else if (ev.type === "result") {
      result = {
        ok: !ev.is_error, costUsd: ev.total_cost_usd, turns: ev.num_turns,
        tokens: ev.usage ? { input: ev.usage.input_tokens ?? 0, output: ev.usage.output_tokens ?? 0, cacheRead: ev.usage.cache_read_input_tokens, cacheWrite: ev.usage.cache_creation_input_tokens } : undefined,
        finalText: String(ev.result ?? ""), error: ev.is_error ? String(ev.result ?? ev.subtype) : undefined,
      };
    }
  };

  return runCliProcess({
    name: "Claude", executable: o.cfg.executable, setting: "leanify.claudeCode.executable", args, jobDir: o.jobDir, stdin: o.task, stderrFile: "claude-stderr.txt",
    env: { MCP_TOOL_TIMEOUT: String(o.toolTimeoutMs), MCP_TIMEOUT: "60000" },
    timeoutMinutes: o.timeoutMinutes, log: o.log, signal: o.signal, onEvent, result: () => result,
  });
}
