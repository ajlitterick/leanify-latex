// Pick the model backend. Whatever the provider, the model only ever gets lean_check and submit (and
// library_search when a library index is configured),
// and every submission is verified by the same ToolHost.

import * as fs from "fs";
import * as path from "path";
import { LeanifyConfig, Secrets } from "../../config";
import { LeanRunner } from "../../lean/runner";
import { JobFile } from "../types";
import { ToolHost, toolNames } from "../toolHost";
import { AgentRun } from "./common";
import { runClaudeCode } from "./claudeCode";
import { runCodex } from "./codex";
import { runAntigravity } from "./antigravity";
import { runAnthropic } from "./anthropic";
import { runOpenAI } from "./openai";

export type { AgentRun } from "./common";

export interface BackendOptions {
  config: LeanifyConfig;
  secrets: Secrets;
  job: JobFile;
  jobDir: string;
  runner: LeanRunner;
  systemPrompt: string;
  task: string;
  mcpServerScript: string;     // agent-CLI backends only
  nodeExecutable: string;      // agent-CLI backends only
  log: (s: string) => void;
  signal?: AbortSignal;
}

export async function runBackend(o: BackendOptions): Promise<AgentRun> {
  fs.writeFileSync(path.join(o.jobDir, "task.md"), o.task, "utf8");
  fs.writeFileSync(path.join(o.jobDir, "system.md"), o.systemPrompt, "utf8");
  const { agent } = o.config;

  // Agent CLIs: the tools are served to the CLI by the leanify MCP server, a separate process.
  if (agent.provider === "claude-code" || agent.provider === "codex" || agent.provider === "antigravity") {
    const cli = {
      timeoutMinutes: agent.timeoutMinutes, jobDir: o.jobDir,
      systemPrompt: o.systemPrompt, task: o.task, mcpServerScript: o.mcpServerScript,
      nodeExecutable: o.nodeExecutable, toolTimeoutMs: (o.config.runner.timeoutSeconds + 180) * 1000, tools: toolNames(o.job),
      log: o.log, signal: o.signal,
    };
    if (agent.provider === "codex") return runCodex({ ...cli, cfg: o.config.codex });
    if (agent.provider === "antigravity") return runAntigravity({ ...cli, cfg: o.config.antigravity });
    return runClaudeCode({ ...cli, cfg: o.config.claudeCode });
  }

  // In-process backends: the tools run right here, with a log file like the MCP server's.
  const logFile = path.join(o.jobDir, "tools.log");
  const toolLog = (s: string) => fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${s}\n`);
  const host = new ToolHost(o.jobDir, o.job, o.runner, toolLog, o.signal);
  const loop = { systemPrompt: o.systemPrompt, task: o.task, host, log: o.log, signal: o.signal, maxTurns: agent.maxTurns, timeoutMinutes: agent.timeoutMinutes };
  const run = agent.provider === "anthropic"
    ? await runAnthropic(o.config.anthropic, o.secrets.anthropicApiKey, loop)
    : await runOpenAI(o.config.openai, o.secrets.openaiApiKey, loop);
  fs.writeFileSync(path.join(o.jobDir, "agent-run.json"), JSON.stringify(run, null, 2), "utf8");
  return run;
}
