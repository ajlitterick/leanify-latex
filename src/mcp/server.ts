// Minimal MCP stdio server (newline-delimited JSON-RPC 2.0) exposing the ToolHost tools to the
// agent-CLI backends (Claude Code, Codex, Antigravity). Started by the CLI from the job's MCP config with LEANIFY_JOB=<job dir>.

import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import { makeRunner } from "../lean/runner";
import { JobFile } from "../agent/types";
import { ToolHost, TOOL_SPECS } from "../agent/toolHost";
import pkg from "../../package.json";

const jobDir = process.env.LEANIFY_JOB ?? process.argv[2];
if (!jobDir) { process.stderr.write("leanify-mcp: LEANIFY_JOB not set\n"); process.exit(2); }
const job: JobFile = JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8"));
const runner = makeRunner(job.runner);
const logFile = path.join(jobDir, "mcp.log");
const log = (s: string) => fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${s}\n`);
const host = new ToolHost(jobDir, job, runner, log);

function send(msg: unknown) { process.stdout.write(JSON.stringify(msg) + "\n"); }

async function handle(req: any) {
  const { id, method, params } = req;
  if (id === undefined || id === null) return; // notification
  switch (method) {
    case "initialize":
      return send({ jsonrpc: "2.0", id, result: {
        protocolVersion: params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "leanify", version: pkg.version },
      } });
    case "ping":
      return send({ jsonrpc: "2.0", id, result: {} });
    case "tools/list":
      return send({ jsonrpc: "2.0", id, result: { tools: TOOL_SPECS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) } });
    case "tools/call": {
      const r = await host.call(String(params?.name), params?.arguments ?? {});
      return send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: r.text }], isError: r.isError } });
    }
    case "resources/list": return send({ jsonrpc: "2.0", id, result: { resources: [] } });
    case "prompts/list": return send({ jsonrpc: "2.0", id, result: { prompts: [] } });
    default:
      return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}

log(`server started (mode ${job.mode}, runner ${runner.describe()})`);
const rl = readline.createInterface({ input: process.stdin });
let queue: Promise<void> = Promise.resolve();
rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  queue = queue.then(() => handle(req)).catch((e) => log(`error: ${e?.stack ?? e}`));
});
// Finish in-flight calls before exiting when the client closes stdin.
rl.on("close", () => { void queue.finally(() => process.exit(0)); });
