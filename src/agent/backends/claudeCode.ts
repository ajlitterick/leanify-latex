// Run the Claude Code CLI headless, with no built-in tools and only the leanify MCP server.

import { spawn, spawnSync, ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { ClaudeCodeConfig } from "../../config";
import { AgentRun } from "./common";

export interface ClaudeCodeOptions {
  cfg: ClaudeCodeConfig;
  timeoutMinutes: number;
  jobDir: string;
  systemPrompt: string;
  task: string;
  mcpServerScript: string;     // absolute path of dist/mcpServer.js
  nodeExecutable: string;      // node, or VS Code's Electron with ELECTRON_RUN_AS_NODE=1
  toolTimeoutMs: number;
  log: (line: string) => void;
  signal?: AbortSignal;
}

function killTree(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  else try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
}

const short = (s: string, n = 160) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n) + "..." : t; };

export function runClaudeCode(o: ClaudeCodeOptions): Promise<AgentRun> {
  const mcpConfig = {
    mcpServers: {
      leanify: {
        type: "stdio",
        command: o.nodeExecutable,
        args: [o.mcpServerScript],
        env: { LEANIFY_JOB: o.jobDir, ELECTRON_RUN_AS_NODE: "1" },
      },
    },
  };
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
    "--allowedTools", "mcp__leanify__lean_check,mcp__leanify__submit",
    "--system-prompt-file", sysPath,
    "--no-session-persistence",
  ];
  if (o.cfg.model) args.push("--model", o.cfg.model);
  if (o.cfg.maxBudgetUsd > 0) args.push("--max-budget-usd", String(o.cfg.maxBudgetUsd));

  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, MCP_TOOL_TIMEOUT: String(o.toolTimeoutMs), MCP_TIMEOUT: "60000" };
    delete env.ELECTRON_RUN_AS_NODE; // claude itself must not inherit this
    let child: ChildProcess;
    try {
      child = spawn(o.cfg.executable, args, { cwd: o.jobDir, env, windowsHide: true, detached: process.platform !== "win32" });
    } catch (e: any) {
      resolve({ ok: false, finalText: "", error: `could not start ${o.cfg.executable}: ${e?.message ?? e}` });
      return;
    }
    const transcript = fs.createWriteStream(path.join(o.jobDir, "transcript.jsonl"));
    let buf = "";
    let result: AgentRun = { ok: false, finalText: "" };
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; o.log("time limit reached, stopping Claude"); killTree(child); }, o.timeoutMinutes * 60000);
    const onAbort = () => { o.log("cancelled"); killTree(child); };
    o.signal?.addEventListener("abort", onAbort, { once: true });

    const onLine = (line: string) => {
      transcript.write(line + "\n");
      let ev: any;
      try { ev = JSON.parse(line); } catch { o.log(short(line)); return; }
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
            o.log(nm === "lean_check" ? `-> lean_check (${String(c.input?.code ?? "").split("\n").length} lines)` : `-> ${nm} (${c.input?.verdict ?? ""})`);
          }
        }
      } else if (ev.type === "user") {
        for (const c of ev.message?.content ?? []) {
          if (c.type === "tool_result") {
            const t = Array.isArray(c.content) ? c.content.map((x: any) => x.text ?? "").join("") : String(c.content ?? "");
            o.log(`   ${short(t.split("\n")[0], 200)}`);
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
    child.stdout!.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) onLine(l); }
    });
    child.stderr!.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", (e) => { stderr += `\n${e.message}`; });
    child.on("close", (code) => {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      if (buf.trim()) onLine(buf.trim());
      transcript.end();
      if (stderr.trim()) fs.writeFileSync(path.join(o.jobDir, "claude-stderr.txt"), stderr, "utf8");
      if (timedOut) result = { ...result, ok: false, error: "time limit reached" };
      else if (o.signal?.aborted) result = { ...result, ok: false, error: "cancelled" };
      else if (code !== 0 && !result.error) result = { ...result, ok: false, error: `claude exited with ${code}: ${short(stderr, 500)}` };
      resolve(result);
    });
    // The task goes on stdin (no argv limits).
    child.stdin!.end(o.task, "utf8");
  });
}

