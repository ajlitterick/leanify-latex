// Compile a Lean file inside a Lean+Mathlib project, locally or on a remote machine over ssh.

import { spawn, spawnSync, ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { RunnerConfig } from "../config";
import { LeanDiagnostic, parseLeanOutput } from "./diagnostics";

export interface CheckResult {
  exitCode: number;          // lean's exit status; 124 = timeout; 255 = ssh failure; -1 = spawn failure
  timedOut: boolean;
  output: string;            // lean's raw stdout+stderr (file messages)
  diagnostics: LeanDiagnostic[];
  relPath: string;           // path of the file inside the project
  seconds: number;
}

export interface LeanRunner {
  check(code: string, name: string, signal?: AbortSignal): Promise<CheckResult>;
  /** Lean version and Mathlib revision, for the prompt and the cache key. */
  versionInfo(signal?: AbortSignal): Promise<string>;
  describe(): string;
}

export function makeRunner(cfg: RunnerConfig): LeanRunner {
  return cfg.mode === "ssh" ? new SshRunner(cfg) : new LocalRunner(cfg);
}

/** Module-safe file name: letters, digits, underscore; must start with a capital letter. */
export function safeModuleName(name: string): string {
  let s = name.replace(/[^A-Za-z0-9_]/g, "_");
  if (!/^[A-Z]/.test(s)) s = "L" + s;
  return s.slice(0, 80);
}

function killTree(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  } else {
    try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch { /* ignore */ } }
  }
}

function run(cmd: string, args: string[], opts: { cwd?: string; input?: string; timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv }):
  Promise<{ code: number; out: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let out = "";
    let timedOut = false;
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, windowsHide: true, detached: process.platform !== "win32" });
    } catch (e: any) {
      resolve({ code: -1, out: String(e?.message ?? e), timedOut: false });
      return;
    }
    const kill = () => killTree(child);
    const timer = setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs);
    opts.signal?.addEventListener("abort", kill, { once: true });
    child.stdout!.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.stderr!.on("data", (d: Buffer) => (out += d.toString("utf8")));
    child.on("error", (e: Error) => { out += `\n[spawn error] ${e.message}`; });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", kill);
      resolve({ code: timedOut ? 124 : code ?? -1, out, timedOut });
    });
    if (opts.input !== undefined) child.stdin!.end(opts.input, "utf8");
    else child.stdin!.end();
  });
}

class LocalRunner implements LeanRunner {
  constructor(private cfg: RunnerConfig) {}
  describe() { return `local: ${this.cfg.projectPath}`; }

  async check(code: string, name: string, signal?: AbortSignal): Promise<CheckResult> {
    const rel = path.posix.join(this.cfg.subdir, safeModuleName(name) + ".lean");
    const abs = path.join(this.cfg.projectPath, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, code, "utf8");
    const t0 = Date.now();
    const r = await run(this.cfg.lakeExecutable, ["env", "lean", "--json", rel], {
      cwd: this.cfg.projectPath, timeoutMs: this.cfg.timeoutSeconds * 1000, signal,
    });
    if (!this.cfg.keepFiles) { try { fs.unlinkSync(abs); } catch { /* ignore */ } }
    return {
      exitCode: r.code, timedOut: r.timedOut, output: r.out,
      diagnostics: parseLeanOutput(r.out, rel).diagnostics, relPath: rel, seconds: (Date.now() - t0) / 1000,
    };
  }

  async versionInfo(signal?: AbortSignal): Promise<string> {
    const r = await run(this.cfg.lakeExecutable, ["env", "lean", "--version"], { cwd: this.cfg.projectPath, timeoutMs: 60000, signal });
    let mathlib = "";
    try {
      const man = JSON.parse(fs.readFileSync(path.join(this.cfg.projectPath, "lake-manifest.json"), "utf8"));
      const m = man.packages?.find((p: any) => p.name === "mathlib");
      if (m) mathlib = `Mathlib ${m.inputRev ?? ""} (rev ${String(m.rev).slice(0, 8)})`;
    } catch { /* ignore */ }
    return `${r.out.trim()}\n${mathlib}`.trim();
  }
}

/** Quote for a POSIX shell. `~/...` keeps the tilde expandable. */
export function shq(s: string): string {
  if (s === "~") return "~";
  if (s.startsWith("~/")) return '~/' + shq(s.slice(2));
  return "'" + s.replace(/'/g, `'\\''`) + "'";
}

class SshRunner implements LeanRunner {
  constructor(private cfg: RunnerConfig) {}
  describe() { return `ssh ${this.cfg.host}: ${this.cfg.projectPath}`; }

  private sshArgs(): string[] {
    return ["-T", ...this.cfg.sshOptions, this.cfg.host, "bash -l -s"];
  }

  private prelude(): string {
    return [
      `cd ${shq(this.cfg.projectPath)} || { printf 'leanify: no such project %s\\n' ${shq(this.cfg.projectPath)}; exit 2; }`,
      this.cfg.preamble,
      `export LEANIFY_PROJECT="$PWD"`,
    ].filter(Boolean).join("\n");
  }

  /** Run a script remotely; the script itself travels on stdin, base64-wrapped (no argv limits). */
  private remote(script: string, timeoutMs: number, signal?: AbortSignal) {
    const b64 = Buffer.from(script, "utf8").toString("base64");
    const wrapper = `f=$(mktemp /tmp/leanify.XXXXXX); base64 -d > "$f" <<'__LEANIFY_B64__'\n${b64.replace(/(.{76})/g, "$1\n")}\n__LEANIFY_B64__\nbash "$f" < /dev/null 2>&1; rc=$?; rm -f "$f"; exit $rc\n`;
    return run(this.cfg.sshExecutable, this.sshArgs(), { input: wrapper, timeoutMs, signal });
  }

  async check(code: string, name: string, signal?: AbortSignal): Promise<CheckResult> {
    const rel = path.posix.join(this.cfg.subdir, safeModuleName(name) + ".lean");
    const codeB64 = Buffer.from(code, "utf8").toString("base64").replace(/(.{76})/g, "$1\n");
    const t = Math.max(1, Math.trunc(Number(this.cfg.timeoutSeconds) || 600));
    const script = `${this.prelude()}
mkdir -p ${shq(path.posix.dirname(rel))}
base64 -d > ${shq(rel)} <<'__LEANIFY_CODE__'
${codeB64}
__LEANIFY_CODE__
${this.cfg.warmCommand ? `( ${this.cfg.warmCommand} ) >/dev/null 2>&1 || true` : ""}
if command -v timeout >/dev/null 2>&1; then
  timeout ${t} lake env lean --json ${shq(rel)}
elif command -v gtimeout >/dev/null 2>&1; then
  gtimeout ${t} lake env lean --json ${shq(rel)}
else
  lake env lean --json ${shq(rel)}
fi
rc=$?
${this.cfg.keepFiles ? "" : `rm -f ${shq(rel)}`}
exit $rc
`;
    const t0 = Date.now();
    const r = await this.remote(script, (t + 120) * 1000, signal);
    return {
      exitCode: r.code, timedOut: r.timedOut || r.code === 124, output: r.out,
      diagnostics: parseLeanOutput(r.out, rel).diagnostics, relPath: rel, seconds: (Date.now() - t0) / 1000,
    };
  }

  async versionInfo(signal?: AbortSignal): Promise<string> {
    const script = `${this.prelude()}
lake env lean --version
python3 - <<'PY' 2>/dev/null || grep -A6 '"name": "mathlib"' lake-manifest.json | head -3
import json
m = [p for p in json.load(open("lake-manifest.json"))["packages"] if p["name"] == "mathlib"]
if m: print(f"Mathlib {m[0].get('inputRev','')} (rev {m[0]['rev'][:8]})")
PY
`;
    const r = await this.remote(script, 120000, signal);
    if (r.code !== 0) throw new Error(`ssh ${this.cfg.host} failed (exit ${r.code}):\n${r.out}`);
    return r.out.trim();
  }
}
