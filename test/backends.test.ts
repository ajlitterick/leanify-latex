// The API agent loops, driven by scripted local mock servers (no network, no Lean, no cost).

import { describe, it, expect, beforeEach } from "vitest";
import * as http from "http";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { AddressInfo } from "net";
import { ToolHost, validateInput } from "../src/agent/toolHost";
import { runOpenAI } from "../src/agent/backends/openai";
import { runAnthropic } from "../src/agent/backends/anthropic";
import { LeanRunner, CheckResult } from "../src/lean/runner";
import { JobFile } from "../src/agent/types";
import { defaultConfig } from "../src/config";

const GOOD = "import Mathlib\n\ntheorem leanify_main (n : ℕ) : n + 0 = n := by simp\n";

/** Fake Lean: everything compiles; `sorry` in the code shows up as sorryAx, on the exact #print axioms line. */
const fakeRunner: LeanRunner = {
  describe: () => "fake",
  versionInfo: async () => "fake",
  check: async (code: string): Promise<CheckResult> => {
    const lines = code.split("\n");
    const printIdx = lines.findIndex((l) => l.includes("#print axioms _root_.leanify_main"));
    const axMatch = /Leanify\.Context\.(\w+)/.exec(code);
    const extra = axMatch ? `, Leanify.Context.${axMatch[1]}` : "";
    return {
      exitCode: 0, timedOut: false, output: "", relPath: "x.lean", seconds: 0.1,
      diagnostics: [{
        line: printIdx >= 0 ? printIdx + 1 : 1, col: 0, severity: "info",
        message: `'leanify_main' depends on axioms: [propext${/sorry/.test(code) ? ", sorryAx" : ""}${extra}]`,
      }],
    };
  },
};

let jobDir: string;
let host: ToolHost;
const job: JobFile = { id: "T", mode: "main", runner: defaultConfig.runner, contextAxioms: [], maxRejections: 2 };
beforeEach(() => {
  jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "leanify-test-"));
  host = new ToolHost(jobDir, job, fakeRunner);
});

/** Start a server that answers successive POSTs with the scripted handlers; records request bodies. */
async function mockServer(handlers: ((body: any, res: http.ServerResponse) => void)[]) {
  const bodies: any[] = [];
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (d) => (data += d));
    req.on("end", () => {
      const body = JSON.parse(data || "{}");
      bodies.push(body);
      const h = handlers[Math.min(bodies.length - 1, handlers.length - 1)];
      h(body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, bodies, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const submitArgs = (verdict: string, code = GOOD) => ({ verdict, lean_code: code, back_translation: "n + 0 = n for all n", summary: "fine" });
const loop = (h: ToolHost) => ({ systemPrompt: "sys", task: "task", host: h, log: () => {}, maxTurns: 10, timeoutMinutes: 1 });

describe("validateInput", () => {
  it("accepts good inputs", () => {
    expect(validateInput("lean_check", { code: "x" })).toBeUndefined();
    expect(validateInput("submit", submitArgs("certified"))).toBeUndefined();
  });
  it("rejects malformed inputs", () => {
    expect(validateInput("lean_check", {})).toMatch(/missing "code"/);
    expect(validateInput("submit", { ...submitArgs("certified"), verdict: "proved" })).toMatch(/verdict/);
    expect(validateInput("submit", { ...submitArgs("certified"), hypotheses: "h" })).toMatch(/array/);
    expect(validateInput("submit", { ...submitArgs("certified"), hypotheses: [{ lean_name: "h", tex: "x", tex_line: "1});alert(1)" }] })).toMatch(/hypotheses/);
    expect(validateInput("submit", { ...submitArgs("certified"), strengthenings: [{ description: "x", lean_name: "a\n#eval 1" }] })).toMatch(/strengthenings/);
    expect(validateInput("submit", { ...submitArgs("certified"), first_problem: { tex_line: 1, kind: "bogus", explanation: "x" } })).toMatch(/first_problem/);
    expect(validateInput("submit", "nope")).toMatch(/object/);
  });

  it("rejects fabricated Leanify.Context axioms and serializes concurrent submits", async () => {
    const cheat = "import Mathlib\nnamespace Leanify.Context\naxiom fake : False\nend Leanify.Context\ntheorem leanify_main : False := Leanify.Context.fake\n";
    const r = await host.call("submit", submitArgs("certified", cheat));
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/REFUSED/);
    expect(host.done).toBe(false);

    const [s1, s2] = await Promise.all([
      host.call("submit", submitArgs("certified", GOOD)),
      host.call("submit", submitArgs("certified", GOOD)),
    ]);
    expect(s1.text).toMatch(/Accepted/);
    expect(s2.text).toMatch(/already been accepted/);
  });
});

describe("OpenAI-compatible loop", () => {
  const chat = (message: any, finish = "tool_calls") => (_b: any, res: http.ServerResponse) => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "c", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  };
  const call = (id: string, name: string, args: unknown) => ({ id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });

  it("runs tools, recovers from bad JSON, nudges, and stops at an accepted submission", async () => {
    const srv = await mockServer([
      chat({ content: null, tool_calls: [call("1", "lean_check", { code: GOOD }), call("2", "lean_check", "{not json")] }),
      chat({ content: "I think we're done." }, "stop"),          // forgot to submit -> nudge
      chat({ content: null, tool_calls: [call("3", "submit", submitArgs("certified"))] }),
      chat({ content: "should never be requested" }, "stop"),
    ]);
    try {
      const run = await runOpenAI({ ...defaultConfig.openai, preset: "custom", baseUrl: srv.url, model: "m" }, undefined, loop(host));
      expect(run.ok).toBe(true);
      expect(srv.bodies).toHaveLength(3);
      // both tool results came back, the bad-JSON one as an error
      const toolMsgs = srv.bodies[1].messages.filter((m: any) => m.role === "tool");
      expect(toolMsgs.map((m: any) => m.tool_call_id)).toEqual(["1", "2"]);
      expect(toolMsgs[1].content).toMatch(/INVALID_JSON/);
      expect(srv.bodies[2].messages.at(-1).content).toMatch(/not called `submit`/);
      expect(srv.bodies[0].tools.map((t: any) => t.function.name)).toEqual(["lean_check", "submit"]);
      expect(JSON.parse(fs.readFileSync(path.join(jobDir, "verification.json"), "utf8")).verdict).toBe("certified");
      expect(run.tokens).toEqual({ input: 30, output: 15 });
    } finally { await srv.close(); }
  });

  it("refuses a false certificate, then accepts the honest partial result", async () => {
    const sorry = GOOD.replace("simp", "sorry");
    const srv = await mockServer([
      chat({ content: null, tool_calls: [call("1", "submit", submitArgs("certified", sorry))] }),
      chat({ content: null, tool_calls: [call("2", "submit", { ...submitArgs("step_failed", sorry), first_problem: { tex_line: 7, kind: "gap", explanation: "x" } })] }),
    ]);
    try {
      const run = await runOpenAI({ ...defaultConfig.openai, preset: "custom", baseUrl: srv.url, model: "m" }, undefined, loop(host));
      expect(run.ok).toBe(true);
      expect(srv.bodies[1].messages.at(-1).content).toMatch(/^ERROR: REFUSED/);
      expect(JSON.parse(fs.readFileSync(path.join(jobDir, "verification.json"), "utf8")).verdict).toBe("step_failed");
    } finally { await srv.close(); }
  });

  it("reports auth failures clearly", async () => {
    const srv = await mockServer([(_b, res) => { res.statusCode = 401; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ error: { message: "bad key" } })); }]);
    try {
      const run = await runOpenAI({ ...defaultConfig.openai, preset: "custom", baseUrl: srv.url, model: "m" }, "k", loop(host));
      expect(run.ok).toBe(false);
      expect(run.authFailed).toBe(true);
      expect(run.error).toMatch(/authentication failed/);
    } finally { await srv.close(); }
  });
});

describe("Anthropic loop", () => {
  /** Serve one assistant message as an SSE stream (the shape the Messages API streams). */
  const sse = (content: any[], stop: string) => (_b: any, res: http.ServerResponse) => {
    res.setHeader("content-type", "text/event-stream");
    const ev = (type: string, data: any) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev("message_start", { message: { id: "m", type: "message", role: "assistant", model: "claude-test", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 50, cache_creation_input_tokens: 0 } } });
    content.forEach((b, index) => {
      if (b.type === "text") {
        ev("content_block_start", { index, content_block: { type: "text", text: "" } });
        ev("content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
      } else {
        ev("content_block_start", { index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
        const json = JSON.stringify(b.input);
        ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: json.slice(0, 10) } });
        ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: json.slice(10) } });
      }
      ev("content_block_stop", { index });
    });
    ev("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } });
    ev("message_stop", {});
    res.end();
  };

  it("streams tool calls, returns all results in one user turn, keeps history append-only", async () => {
    const srv = await mockServer([
      sse([{ type: "text", text: "Compiling." }, { type: "tool_use", id: "t1", name: "lean_check", input: { code: GOOD } }, { type: "tool_use", id: "t2", name: "lean_check", input: { code: GOOD } }], "tool_use"),
      sse([{ type: "tool_use", id: "t3", name: "submit", input: submitArgs("certified") }], "tool_use"),
    ]);
    try {
      const run = await runAnthropic({ ...defaultConfig.anthropic, model: "claude-opus-5-5", baseUrl: srv.url }, "test-key", loop(host));
      expect(run.ok).toBe(true);
      expect(srv.bodies).toHaveLength(2);
      const b0 = srv.bodies[0];
      expect(b0.model).toBe("claude-opus-5-5");
      expect(b0.thinking).toEqual({ type: "adaptive" });
      expect(b0.output_config).toEqual({ effort: "high" });
      expect(b0.tools[0].eager_input_streaming).toBeUndefined(); // custom base URL: off
      expect(b0.fallbacks).toBeUndefined();
      const msgs = srv.bodies[1].messages;
      expect(msgs).toHaveLength(3);
      expect(msgs[1].content.map((c: any) => c.type)).toEqual(["text", "tool_use", "tool_use"]);
      expect(msgs[2].content.map((c: any) => [c.type, c.tool_use_id])).toEqual([["tool_result", "t1"], ["tool_result", "t2"]]);
      expect(run.tokens).toMatchObject({ input: 200, output: 40, cacheRead: 100 });
      expect(run.costIsEstimate).toBe(true);
      expect(fs.existsSync(path.join(jobDir, "submission.json"))).toBe(true);
    } finally { await srv.close(); }
  });

  it("stops on a refusal without running that turn's tools", async () => {
    const srv = await mockServer([sse([{ type: "tool_use", id: "t1", name: "lean_check", input: { code: GOOD } }], "refusal")]);
    try {
      const run = await runAnthropic({ ...defaultConfig.anthropic, baseUrl: srv.url }, "k", loop(host));
      expect(run.ok).toBe(false);
      expect(run.error).toMatch(/declined/);
      expect(fs.existsSync(path.join(jobDir, "attempts"))).toBe(false);
    } finally { await srv.close(); }
  });

  it("maps a 401 to a helpful message", async () => {
    const srv = await mockServer([(_b, res) => { res.statusCode = 401; res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } })); }]);
    try {
      const run = await runAnthropic({ ...defaultConfig.anthropic, baseUrl: srv.url }, "bad", loop(host));
      expect(run.authFailed).toBe(true);
      expect(run.error).toMatch(/Choose model provider|ant auth login/);
    } finally { await srv.close(); }
  });

  it("falls back automatically if a model rejects adaptive thinking with 400", async () => {
    const srv = await mockServer([
      (_b, res) => {
        res.statusCode = 400;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "thinking.type adaptive is not supported" } }));
      },
      sse([{ type: "tool_use", id: "t1", name: "submit", input: submitArgs("certified") }], "tool_use"),
    ]);
    try {
      const run = await runAnthropic({ ...defaultConfig.anthropic, model: "claude-future-lite", baseUrl: srv.url }, "k", loop(host));
      expect(run.ok).toBe(true);
      expect(srv.bodies).toHaveLength(2);
      expect(srv.bodies[0].thinking).toEqual({ type: "adaptive" });
      expect(srv.bodies[1].thinking).toBeUndefined();
      expect(srv.bodies[1].output_config).toBeUndefined();
    } finally { await srv.close(); }
  });
});
