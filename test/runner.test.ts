import { describe, it, expect } from "vitest";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { harnessScript } from "../src/lean/runner";

// The ssh runner ships a bash script to the remote machine. Run it here, under bash, against stub
// `lake` / `timeout` commands, so a bash mistake (a syntax error, a marker that expands to nothing)
// fails a test instead of making every `submit` fail with an empty reason.

const hasBash = !spawnSync("bash", ["-c", "true"]).error;
// Git Bash on Windows wants /c/... (a `C:/...` entry would be split at the colon in PATH).
const fwd = (p: string) => p.replace(/\\/g, "/").replace(/^([A-Za-z]):\//, (m, d: string) => (process.platform === "win32" ? `/${d.toLowerCase()}/` : m));
const cfg = { subdir: "Workbench/Leanify", warmCommand: "", timeoutSeconds: 60, keepFiles: false };

function runScript(opts: { subFails?: boolean; keepFiles?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leanify-runner-"));
  try {
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    // `timeout N cmd...` just runs cmd; `lake env lean ...` records its arguments and LEAN_PATH.
    fs.writeFileSync(path.join(bin, "timeout"), `#!/bin/bash\nshift\nexec "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "lake"),
      `#!/bin/bash\necho "LAKE $* LEAN_PATH=$LEAN_PATH" >> "${fwd(dir)}/calls.log"\n` +
      // emulate `-o X`: create the .olean
      `while [ $# -gt 0 ]; do [ "$1" = "-o" ] && touch "$2"; shift; done\n` +
      `${opts.subFails ? `case "$*" in *_Verify*) ;; *) echo '{"severity":"error"}'; exit 1;; esac\n` : ""}` +
      `echo '{"severity":"information"}'\nexit 0\n`, { mode: 0o755 });
    const prelude = `cd '${fwd(dir)}' || exit 2\nexport PATH='${fwd(bin)}':"$PATH"`;
    const script = harnessScript(prelude, { ...cfg, keepFiles: !!opts.keepFiles }, "J1_final_1", "import Mathlib\ntheorem leanify_main : True := trivial\n",
      "import J1_final_1\n\n#print axioms _root_.leanify_main\n");
    const file = path.join(dir, "script.sh");
    fs.writeFileSync(file, script, "utf8");
    const syntax = spawnSync("bash", ["-n", fwd(file)], { encoding: "utf8" });
    const r = spawnSync("bash", [fwd(file)], { encoding: "utf8", input: "" });
    const calls = fs.existsSync(path.join(dir, "calls.log")) ? fs.readFileSync(path.join(dir, "calls.log"), "utf8") : "";
    const left = fs.existsSync(path.join(dir, cfg.subdir)) ? fs.readdirSync(path.join(dir, cfg.subdir)) : [];
    return { syntax, r, calls, left, out: r.stdout + r.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Each case starts bash twice, which takes seconds under Git Bash on Windows.
describe.skipIf(!hasBash)("ssh runner harness script (run under bash)", { timeout: 60000 }, () => {
  it("is valid bash", () => {
    const { syntax } = runScript();
    expect(syntax.stderr).toBe("");
    expect(syntax.status).toBe(0);
  });

  it("prints parseable markers and exits 0", () => {
    const { r, out } = runScript();
    expect(r.status).toBe(0);
    expect(/__LEANIFY_SUB_RC=(\d+)__/.exec(out)?.[1]).toBe("0");
    expect(out).toContain("__LEANIFY_HARNESS_START__");
    expect(/__LEANIFY_HARNESS_RC=(\d+)__/.exec(out)?.[1]).toBe("0");
  });

  it("compiles the submission with -o, then the harness with the submission directory on LEAN_PATH", () => {
    const { calls } = runScript();
    const [sub, har] = calls.trim().split("\n");
    expect(sub).toContain("env lean --json -R Workbench/Leanify -o Workbench/Leanify/J1_final_1.olean Workbench/Leanify/J1_final_1.lean");
    expect(har).toContain("env lean --json Workbench/Leanify/J1_final_1_Verify.lean");
    expect(har).toMatch(/LEAN_PATH=.*\/Workbench\/Leanify/);
  });

  it("cleans up its files", () => {
    expect(runScript().left).toEqual([]);
  });

  it("keeps the submission only with keepFiles", () => {
    expect(runScript({ keepFiles: true }).left).toEqual(["J1_final_1.lean"]);
  });

  it("reports a failed compile, skips the harness, and still cleans up", () => {
    const { r, out, calls, left } = runScript({ subFails: true });
    expect(r.status).toBe(0);
    expect(/__LEANIFY_SUB_RC=(\d+)__/.exec(out)?.[1]).toBe("1");
    expect(out).not.toContain("__LEANIFY_HARNESS_START__");
    expect(calls.trim().split("\n")).toHaveLength(1);
    expect(left).toEqual([]);
  });
});
