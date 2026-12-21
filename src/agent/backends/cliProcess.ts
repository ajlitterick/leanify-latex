// Shared plumbing for the agent-CLI backends (Claude Code, Codex, Antigravity): spawn the CLI in the
// job directory, feed it stdin, read its JSONL event stream line by line, and enforce the time limit.

import { spawn, ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { killTree } from "../../util/proc";
import { resolveExecutable } from "../../util/exec";
import { AgentRun, short } from "./common";

export interface CliProcessOptions {
  name: string;                // for messages: "Claude", "Codex", ...
  executable: string;
  setting?: string;            // the setting holding `executable`, named in "not found" messages
  args: string[];
  jobDir: string;              // cwd; transcript.jsonl and the stderr file are written here
  stdin: string;
  stderrFile: string;          // e.g. "claude-stderr.txt"
  env?: Record<string, string>;
  timeoutMinutes: number;
  log: (line: string) => void;
  signal?: AbortSignal;
  /** Called for each JSON event on stdout. Lines that are not JSON are logged instead. */
  onEvent: (ev: any) => void;
  /** The run as seen in the event stream, asked for once the process has exited. */
  result: (stderr: string) => AgentRun;
}

/** What every agent-CLI backend is given. */
export interface CliBackendOptions {
  timeoutMinutes: number;
  jobDir: string;
  systemPrompt: string;
  task: string;
  mcpServerScript: string;     // absolute path of dist/mcpServer.js
  nodeExecutable: string;      // node, or VS Code's Electron with ELECTRON_RUN_AS_NODE=1
  toolTimeoutMs: number;
  /** Names of the leanify tools to allow (default lean_check and submit). */
  tools?: string[];
  log: (line: string) => void;
  signal?: AbortSignal;
}

export const DEFAULT_TOOLS = ["lean_check", "submit"];

/** MCP server entry for the leanify tools, in the `command`/`args`/`env` shape all three CLIs share. */
export const leanifyMcpServer = (nodeExecutable: string, mcpServerScript: string, jobDir: string) => ({
  command: nodeExecutable,
  args: [mcpServerScript],
  env: { LEANIFY_JOB: jobDir, ELECTRON_RUN_AS_NODE: "1" },
});

export function runCliProcess(o: CliProcessOptions): Promise<AgentRun> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...o.env };
    delete env.ELECTRON_RUN_AS_NODE; // the CLI itself must not inherit this
    let child: ChildProcess;
    const exe = resolveExecutable(o.executable, { setting: o.setting });
    if (exe.error !== undefined) {
      resolve({ ok: false, finalText: "", error: `could not start ${o.name}: ${exe.error}` });
      return;
    }
    try {
      child = spawn(exe.path, o.args, { cwd: o.jobDir, env, windowsHide: true, detached: process.platform !== "win32" });
    } catch (e: any) {
      resolve({ ok: false, finalText: "", error: `could not start ${o.executable}: ${e?.message ?? e}` });
      return;
    }
    const transcript = fs.createWriteStream(path.join(o.jobDir, "transcript.jsonl"));
    let buf = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; o.log(`time limit reached, stopping ${o.name}`); killTree(child); }, o.timeoutMinutes * 60000);
    const onAbort = () => { o.log("cancelled"); killTree(child); };
    o.signal?.addEventListener("abort", onAbort, { once: true });

    const onLine = (line: string) => {
      transcript.write(line + "\n");
      let ev: any;
      try { ev = JSON.parse(line); } catch { o.log(short(line, 160)); return; }
      try { o.onEvent(ev); } catch (e: any) { o.log(`(could not read an event from ${o.name}: ${e?.message ?? e})`); }
    };
    child.stdout!.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) onLine(l); }
    });
    child.stderr!.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", (e) => { stderr += `\n${e.message}`; });
    child.stdin!.on("error", () => { /* the CLI exited before reading its input; `close` reports why */ });
    child.on("close", (code) => {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      if (buf.trim()) onLine(buf.trim());
      if (stderr.trim()) fs.writeFileSync(path.join(o.jobDir, o.stderrFile), stderr, "utf8");
      let result = o.result(stderr);
      if (timedOut) result = { ...result, ok: false, error: "time limit reached" };
      else if (o.signal?.aborted) result = { ...result, ok: false, error: "cancelled" };
      else if (code !== 0 && !result.error) result = { ...result, ok: false, error: `${o.executable} exited with ${code}: ${short(stderr, 500)}` };
      // Resolve once transcript.jsonl is fully written: a caller may read it as soon as the run is over.
      const final = result;
      transcript.end(() => resolve(final));
    });
    // The task goes on stdin (no argv limits).
    child.stdin!.end(o.stdin, "utf8");
  });
}

/** First line of a tool result, for the progress log. */
export const firstLine = (text: string) => `   ${short(String(text ?? "").split("\n")[0], 200)}`;
