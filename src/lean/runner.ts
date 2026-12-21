// Compile a Lean file inside a Lean+Mathlib project, locally or on a remote machine over ssh.

import { spawn, ChildProcess } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { RunnerConfig } from "../config";
import { LeanDiagnostic, parseLeanOutput } from "./diagnostics";
import { killTree } from "../util/proc";
import { resolveExecutable } from "../util/exec";

export interface CheckResult {
  exitCode: number;          // lean's exit status; 124 = timeout; 255 = ssh failure; -1 = spawn failure
  timedOut: boolean;
  output: string;            // lean's raw stdout+stderr (file messages)
  diagnostics: LeanDiagnostic[];
  relPath: string;           // path of the file inside the project
  seconds: number;
}

export interface VerifyCheckResult {
  submission: CheckResult;
  harness?: CheckResult;
}

export interface LeanRunner {
  check(code: string, name: string, signal?: AbortSignal): Promise<CheckResult>;
  /**
   * Compile `code` to an `.olean` module, then compile `buildHarness(moduleName)` in a separate
   * Lean invocation that imports `moduleName`. Isolates verification commands from the submission.
   */
  checkWithHarness?(
    code: string,
    name: string,
    buildHarness: (moduleName: string) => string,
    signal?: AbortSignal,
  ): Promise<VerifyCheckResult>;
  /** Lean version and Mathlib revision, for the prompt and the cache key. */
  versionInfo(signal?: AbortSignal): Promise<string>;
  describe(): string;
}

export function makeRunner(cfg: RunnerConfig): LeanRunner {
  return cfg.mode === "ssh" ? new SshRunner(cfg) : new LocalRunner(cfg);
}

/** Compile a minimal Mathlib snippet with a unique module name to verify the runner works. */
export function smokeTest(runner: LeanRunner, signal?: AbortSignal): Promise<CheckResult> {
  const name = `LeanifySmoke_${crypto.randomBytes(3).toString("hex")}`;
  return runner.check("import Mathlib\n\nexample : (2 : ℕ) + 2 = 4 := by norm_num\n#check Nat.Prime\n", name, signal);
}

/** Check that the author's library modules can be imported in the project (they must be built there). */
export function libraryTest(runner: LeanRunner, imports: string[], signal?: AbortSignal): Promise<CheckResult> {
  const name = `LeanifyLibrary_${crypto.randomBytes(3).toString("hex")}`;
  return runner.check(`import Mathlib\n${imports.map((m) => `import ${m}`).join("\n")}\n`, name, signal);
}

/** Explain a failed library import: usually the library is not built in the runner's project. */
export function libraryTestAdvice(r: CheckResult, imports: string[]): string {
  return r.exitCode === 0 ? `library imports OK (${imports.join(", ")})`
    : `library imports FAILED (${imports.join(", ")}). Build the library in the Lean project (\`lake build\` there, ` +
      `with the library as the project itself or as a \`require\` in its lakefile), and check the module names.`;
}

/** Module-safe file name: letters, digits, underscore; must start with a capital letter. */
export function safeModuleName(name: string): string {
  let s = name.replace(/[^A-Za-z0-9_]/g, "_");
  if (!/^[A-Z]/.test(s)) s = "L" + s;
  return s.slice(0, 80);
}

const LAKE_SETTING = "leanify.runner.lakeExecutable";

function run(cmd: string, args: string[], opts: { cwd?: string; input?: string; timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; setting?: string }):
  Promise<{ code: number; out: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    let out = "";
    let timedOut = false;
    let child: ChildProcess;
    const exe = resolveExecutable(cmd, { setting: opts.setting });
    if (exe.error !== undefined) { resolve({ code: -1, out: exe.error, timedOut: false }); return; }
    try {
      child = spawn(exe.path, args, { cwd: opts.cwd, env: opts.env ?? process.env, windowsHide: true, detached: process.platform !== "win32" });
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
      cwd: this.cfg.projectPath, timeoutMs: this.cfg.timeoutSeconds * 1000, signal, setting: LAKE_SETTING,
    });
    if (!this.cfg.keepFiles) { try { fs.unlinkSync(abs); } catch { /* ignore */ } }
    return {
      exitCode: r.code, timedOut: r.timedOut, output: r.out,
      diagnostics: parseLeanOutput(r.out, rel).diagnostics, relPath: rel, seconds: (Date.now() - t0) / 1000,
    };
  }

  async checkWithHarness(
    code: string, name: string, buildHarness: (moduleName: string) => string, signal?: AbortSignal,
  ): Promise<VerifyCheckResult> {
    const mod = safeModuleName(name);
    const subRel = path.posix.join(this.cfg.subdir, mod + ".lean");
    const oleanRel = path.posix.join(this.cfg.subdir, mod + ".olean");
    const verRel = path.posix.join(this.cfg.subdir, mod + "_Verify.lean");
    const subDirRel = path.posix.dirname(subRel);
    const subAbs = path.join(this.cfg.projectPath, subRel);
    const oleanAbs = path.join(this.cfg.projectPath, oleanRel);
    const verAbs = path.join(this.cfg.projectPath, verRel);
    fs.mkdirSync(path.dirname(subAbs), { recursive: true });
    fs.writeFileSync(subAbs, code, "utf8");
    const t0 = Date.now();
    try {
      const r1 = await run(this.cfg.lakeExecutable, ["env", "lean", "--json", "-R", subDirRel, "-o", oleanRel, subRel], {
        cwd: this.cfg.projectPath, timeoutMs: this.cfg.timeoutSeconds * 1000, signal, setting: LAKE_SETTING,
      });
      const submission: CheckResult = {
        exitCode: r1.code, timedOut: r1.timedOut, output: r1.out,
        diagnostics: parseLeanOutput(r1.out, subRel).diagnostics, relPath: subRel, seconds: (Date.now() - t0) / 1000,
      };
      const subOk = !submission.timedOut && submission.exitCode === 0 && !submission.diagnostics.some((d) => d.severity === "error");
      if (!subOk || signal?.aborted) return { submission };

      fs.writeFileSync(verAbs, buildHarness(mod), "utf8");
      const subDirAbs = path.resolve(this.cfg.projectPath, subDirRel);
      const leanPath = process.env.LEAN_PATH ? `${subDirAbs}${path.delimiter}${process.env.LEAN_PATH}` : subDirAbs;
      const t1 = Date.now();
      const r2 = await run(this.cfg.lakeExecutable, ["env", "lean", "--json", verRel], {
        cwd: this.cfg.projectPath, timeoutMs: this.cfg.timeoutSeconds * 1000, signal, setting: LAKE_SETTING,
        env: { ...process.env, LEAN_PATH: leanPath },
      });
      const harness: CheckResult = {
        exitCode: r2.code, timedOut: r2.timedOut, output: r2.out,
        diagnostics: parseLeanOutput(r2.out, verRel).diagnostics, relPath: verRel, seconds: (Date.now() - t1) / 1000,
      };
      return { submission, harness };
    } finally {
      for (const f of [oleanAbs, verAbs, ...(this.cfg.keepFiles ? [] : [subAbs])]) {
        try { fs.unlinkSync(f); } catch { /* ignore */ }
      }
    }
  }

  async versionInfo(signal?: AbortSignal): Promise<string> {
    const r = await run(this.cfg.lakeExecutable, ["env", "lean", "--version"], { cwd: this.cfg.projectPath, timeoutMs: 60000, signal, setting: LAKE_SETTING });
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

/**
 * The remote bash script behind `checkWithHarness`: compile the submission to an `.olean`, then compile
 * the verification harness (`harnessText`, which imports the submission) in a second Lean run.
 * It prints `__LEANIFY_SUB_RC=<n>__`, `__LEANIFY_HARNESS_START__` and `__LEANIFY_HARNESS_RC=<n>__`
 * markers that `SshRunner.checkWithHarness` splits the output on, and always cleans up and exits 0.
 *
 * Two bash traps to keep in mind (both once made every submit fail with an empty reason):
 *  - `VAR=value if ...` is a syntax error (an assignment prefix only works on a simple command), and a
 *    syntax error anywhere in the `if` block aborts the whole script before the clean-up;
 *  - `$rc1__` is the variable `rc1__`, so a marker needs `${rc1}__`.
 * `test/runner.test.ts` runs this script through bash to guard both.
 */
export function harnessScript(
  prelude: string, cfg: Pick<RunnerConfig, "subdir" | "warmCommand" | "timeoutSeconds" | "keepFiles">,
  mod: string, code: string, harnessText: string,
): string {
  const subRel = path.posix.join(cfg.subdir, mod + ".lean");
  const oleanRel = path.posix.join(cfg.subdir, mod + ".olean");
  const verRel = path.posix.join(cfg.subdir, mod + "_Verify.lean");
  const subDirRel = path.posix.dirname(subRel);
  const subB64 = Buffer.from(code, "utf8").toString("base64").replace(/(.{76})/g, "$1\n");
  const verB64 = Buffer.from(harnessText, "utf8").toString("base64").replace(/(.{76})/g, "$1\n");
  const t = Math.max(1, Math.trunc(Number(cfg.timeoutSeconds) || 600));
  const runLean = (args: string) =>
    `if command -v timeout >/dev/null 2>&1; then timeout ${t} lake env lean ${args}; elif command -v gtimeout >/dev/null 2>&1; then gtimeout ${t} lake env lean ${args}; else lake env lean ${args}; fi`;
  // The harness needs the submission's directory on LEAN_PATH. `runLean` is an `if`, so the assignment
  // goes in a subshell with `export`, not in front of the command.
  const leanPath = `$PWD/${subDirRel.replace(/(["\\$`])/g, "\\$1")}\${LEAN_PATH:+:\$LEAN_PATH}`;
  return `${prelude}
mkdir -p ${shq(subDirRel)}
base64 -d > ${shq(subRel)} <<'__LEANIFY_CODE__'
${subB64}
__LEANIFY_CODE__
${cfg.warmCommand ? `( ${cfg.warmCommand} ) >/dev/null 2>&1 || true` : ""}
${runLean(`--json -R ${shq(subDirRel)} -o ${shq(oleanRel)} ${shq(subRel)}`)}
rc1=$?
echo "__LEANIFY_SUB_RC=\${rc1}__"
rc2=0
if [ "$rc1" -eq 0 ]; then
  base64 -d > ${shq(verRel)} <<'__LEANIFY_VERIFY__'
${verB64}
__LEANIFY_VERIFY__
  echo "__LEANIFY_HARNESS_START__"
  ( export LEAN_PATH="${leanPath}"; ${runLean(`--json ${shq(verRel)}`)} )
  rc2=$?
  echo "__LEANIFY_HARNESS_RC=\${rc2}__"
fi
rm -f ${shq(oleanRel)} ${shq(verRel)} ${cfg.keepFiles ? "" : shq(subRel)}
exit 0
`;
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
    return run(this.cfg.sshExecutable, this.sshArgs(), { input: wrapper, timeoutMs, signal, setting: "leanify.runner.sshExecutable" });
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

  async checkWithHarness(
    code: string, name: string, buildHarness: (moduleName: string) => string, signal?: AbortSignal,
  ): Promise<VerifyCheckResult> {
    const mod = safeModuleName(name);
    const subRel = path.posix.join(this.cfg.subdir, mod + ".lean");
    const oleanRel = path.posix.join(this.cfg.subdir, mod + ".olean");
    const verRel = path.posix.join(this.cfg.subdir, mod + "_Verify.lean");
    const subDirRel = path.posix.dirname(subRel);
    const t = Math.max(1, Math.trunc(Number(this.cfg.timeoutSeconds) || 600));
    const script = harnessScript(this.prelude(), this.cfg, mod, code, buildHarness(mod));
    const t0 = Date.now();
    const r = await this.remote(script, (t * 2 + 120) * 1000, signal);
    const secs = (Date.now() - t0) / 1000;
    const rc1m = /__LEANIFY_SUB_RC=(\d+)__/.exec(r.out);
    if (!rc1m) {
      return {
        submission: {
          exitCode: r.code === 0 ? -1 : r.code, timedOut: r.timedOut || r.code === 124,
          output: r.out, diagnostics: parseLeanOutput(r.out, subRel).diagnostics, relPath: subRel, seconds: secs,
        },
      };
    }
    const subOut = r.out.slice(0, rc1m.index);
    const rc1 = Number(rc1m[1]);
    const submission: CheckResult = {
      exitCode: rc1, timedOut: r.timedOut || rc1 === 124, output: subOut,
      diagnostics: parseLeanOutput(subOut, subRel).diagnostics, relPath: subRel, seconds: secs,
    };
    const hStart = r.out.indexOf("__LEANIFY_HARNESS_START__");
    const rc2m = /__LEANIFY_HARNESS_RC=(\d+)__/.exec(r.out);
    if (hStart < 0 || !rc2m) return { submission };
    const hOut = r.out.slice(hStart + "__LEANIFY_HARNESS_START__".length, rc2m.index).trim();
    const rc2 = Number(rc2m[1]);
    const harness: CheckResult = {
      exitCode: rc2, timedOut: r.timedOut || rc2 === 124, output: hOut,
      diagnostics: parseLeanOutput(hOut, verRel).diagnostics, relPath: verRel, seconds: secs,
    };
    return { submission, harness };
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
