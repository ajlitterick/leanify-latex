import { describe, it, expect } from "vitest";
import { staticCheck, stripLeanComments, dropHypothesis, disableAutoImplicit, mainBinderNames, verifyCode, verifyStrengthenings, Verdict } from "../src/lean/verify";
import { parseLeanOutput, parseAxioms } from "../src/lean/diagnostics";
import { LeanRunner, CheckResult } from "../src/lean/runner";
import { extractDecl, extractDefinitions } from "../src/pipeline";

const MAIN_OK = `import Mathlib

theorem leanify_main (n : ℕ) (h : 0 < n) : n + 0 = n := by simp
`;

const issues = (code: string) => staticCheck(code).map((i) => i.message);

describe("staticCheck", () => {
  it("accepts a plain file", () => expect(issues(MAIN_OK)).toEqual([]));

  it("rejects forbidden constructs", () => {
    expect(issues(MAIN_OK + "axiom cheat : False\n")[0]).toMatch(/axiom.*outside/);
    expect(issues(MAIN_OK.replace("simp", "native_decide"))[0]).toMatch(/native_decide/);
    expect(issues(MAIN_OK + "\nelab \"foo\" : tactic => pure ()\n")[0]).toMatch(/metaprogramming/);
    expect(issues("import Mathlib\nimport Evil.Module\n" + MAIN_OK.slice(15))[0]).toMatch(/non-library/);
    expect(issues(MAIN_OK + "@[implemented_by foo] def bar := 1\n")[0]).toMatch(/implemented_by/);
    expect(issues("import Mathlib\ntheorem other : True := trivial\n")[0]).toMatch(/no `theorem leanify_main`/);
  });

  it("allows the author's library imports, with their submodules, only when configured", () => {
    const code = "import Mathlib\nimport MyLib.Groups\n" + MAIN_OK.slice(15);
    expect(issues(code)[0]).toMatch(/non-library module MyLib.Groups/);
    expect(staticCheck(code, { allowedImports: ["MyLib"] })).toEqual([]);
    expect(staticCheck(code, { allowedImports: ["MyLib.Groups"] })).toEqual([]);
    // prefix only at a module boundary, and other modules stay forbidden
    expect(staticCheck("import Mathlib\nimport MyLibEvil\n" + MAIN_OK.slice(15), { allowedImports: ["MyLib"] })[0].message).toMatch(/MyLibEvil.*allowed: Mathlib and MyLib/);
    expect(staticCheck("import Mathlib\nimport Other\n" + MAIN_OK.slice(15), { allowedImports: ["MyLib"] }).length).toBe(1);
  });

  it("allows axioms only inside Leanify.Context", () => {
    const ok = "import Mathlib\nnamespace Leanify.Context\naxiom lem_a (n : ℕ) : n = n\nend Leanify.Context\n" + MAIN_OK.slice(15);
    expect(issues(ok)).toEqual([]);
    const nested = "import Mathlib\nnamespace Leanify\nnamespace Context\naxiom lem_a : True\nend Context\nend Leanify\n" + MAIN_OK.slice(15);
    expect(issues(nested)).toEqual([]);
    const other = "import Mathlib\nnamespace Foo\naxiom lem_a : False\nend Foo\n" + MAIN_OK.slice(15);
    expect(issues(other)[0]).toMatch(/outside/);
  });

  it("ignores forbidden words in comments and strings", () => {
    expect(issues(MAIN_OK + "-- native_decide axiom foo\n/- elab #eval -/\n#check \"unsafe\"\n")).toEqual([]);
    expect(stripLeanComments("a /- x /- y -/ z -/ b")).toMatch(/^a\s+b$/);
  });

  it("catches multiline forbidden constructs, char-literal tricks, variables and unclosed namespaces", () => {
    expect(issues("import Mathlib\nset_option\n  debug.skipKernelTC true\ntheorem leanify_main : True := trivial\n")[0]).toMatch(/set_option/);
    expect(issues("import Mathlib\npartial\n  def loop : ℕ := loop\ntheorem leanify_main : True := trivial\n")[0]).toMatch(/partial def/);
    expect(issues("import Mathlib\ntheorem leanify_main : True := by decide\n  +native\n")[0]).toMatch(/decide \+native/);
    // char literal '"' must not start a fake string swallowing `axiom cheat`
    expect(issues("import Mathlib\ndef q1 := '\"'\naxiom cheat : False\ndef q2 := '\"'\ntheorem leanify_main : False := cheat\n")[0]).toMatch(/axiom.*outside/);
    // raw strings are stripped cleanly
    expect(issues(MAIN_OK + 'def s := r#"axiom native_decide"#\n')).toEqual([]);
    // active `variable` is rejected, closed section `variable` before leanify_main is fine
    expect(issues("import Mathlib\nvariable (h : False)\ntheorem leanify_main : False := h\n")[0]).toMatch(/variable/);
    expect(issues("import Mathlib\nsection\nvariable (n : ℕ)\ndef f := n\nend\ntheorem leanify_main : True := trivial\n")).toEqual([]);
    // leanify_main inside namespace or unclosed namespace
    expect(issues("import Mathlib\nnamespace Foo\ntheorem leanify_main : True := trivial\nend Foo\n")[0]).toMatch(/top-level/);
    expect(issues("import Mathlib\nnamespace Foo\n" + MAIN_OK.slice(15)).some((m) => /unclosed namespace/.test(m))).toBe(true);
  });
});

describe("hypothesis surgery", () => {
  const code = `import Mathlib

theorem leanify_main {α : Type*} [Fintype α] [Fact (∀ x : ℕ, 0 ≤ x)] (n m : ℕ) (hn : 3 ≤ n) (hodd : Odd n)
    (hf : ∀ x : ℕ, (x : ℤ) = x) : Even (n ^ 2 - n) := by
  sorry
`;
  it("lists binder names", () => expect(mainBinderNames(code)).toEqual(["α", "n", "m", "hn", "hodd", "hf"]));
  it("drops a single binder", () => {
    const d = dropHypothesis(code, "hodd")!;
    expect(d).not.toContain("hodd");
    expect(d).toContain("(hn : 3 ≤ n)");
    expect(d).toContain(": Even (n ^ 2 - n) := by");
  });
  it("drops one name from a multi-name binder", () => {
    expect(dropHypothesis(code, "m")).toContain("(n : ℕ)");
  });
  it("does not touch the conclusion", () => expect(dropHypothesis(code, "x")).toBeUndefined());
  it("turns off auto-bound implicits right after the imports", () => {
    expect(disableAutoImplicit(code).split("\n").slice(0, 2)).toEqual(["import Mathlib", "set_option autoImplicit false"]);
  });
});

describe("Lean output parsing", () => {
  it("parses --json lines", () => {
    const out = [
      '{"caption":"","data":"unsolved goals\\n⊢ False","endPos":{"column":30,"line":5},"fileName":"F.lean","pos":{"column":19,"line":5},"severity":"error"}',
      '{"caption":"","data":"\'foo\' depends on axioms: [propext, sorryAx]","pos":{"column":0,"line":7},"severity":"information"}',
    ].join("\n");
    const { diagnostics } = parseLeanOutput(out);
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0]).toMatchObject({ line: 5, col: 19, severity: "error", message: "unsolved goals\n⊢ False" });
    expect(parseAxioms(diagnostics[1].message).get("foo")).toEqual(["propext", "sorryAx"]);
  });
  it("parses plain text with continuation lines", () => {
    const { diagnostics } = parseLeanOutput("Foo/B.lean:3:4: error: bad\nmore detail\nFoo/B.lean:9:0: warning: declaration uses `sorry`\n");
    expect(diagnostics.map((d) => [d.line, d.severity, d.message])).toEqual([[3, "error", "bad\nmore detail"], [9, "warning", "declaration uses `sorry`"]]);
  });
  it("parses axiom-free declarations", () => expect(parseAxioms("'x' does not depend on any axioms").get("x")).toEqual([]));
  it("parses an axiom list that Lean wrapped over several lines", () => {
    const msg = "'leanify_main' depends on axioms: [propext,\n Classical.choice,\n Quot.sound,\n Leanify.Context.lem_LeviWeyl,\n Leanify.Context.lem_vgfacts]";
    expect(parseAxioms(msg).get("leanify_main")).toEqual(["propext", "Classical.choice", "Quot.sound", "Leanify.Context.lem_LeviWeyl", "Leanify.Context.lem_vgfacts"]);
    const two = msg + "\n'other' depends on axioms: [propext]";
    expect(parseAxioms(two).get("other")).toEqual(["propext"]);
    expect(parseAxioms("'y' depends on axioms: [propext,\n no closing bracket").has("y")).toBe(false);
  });
  it("extracts the definitions a statement depends on", () => {
    const code = "import Mathlib\n\n/-- doc -/\ndef S (n : ℕ) : ℕ :=\n  ∑ i ∈ Finset.range n, (2 * i + 1)\n\ntheorem leanify_main (n : ℕ) : S n = n ^ 2 := by\n  sorry\n";
    expect(extractDefinitions(code)).toBe("def S (n : ℕ) : ℕ :=\n  ∑ i ∈ Finset.range n, (2 * i + 1)");
  });
  it("extracts declaration headers", () => {
    expect(extractDecl(MAIN_OK, "leanify_main")).toBe("theorem leanify_main (n : ℕ) (h : 0 < n) : n + 0 = n");
    const ax = "namespace Leanify.Context\naxiom lem_a (n : ℕ) :\n    n = n\naxiom lem_b : True\nend Leanify.Context";
    expect(extractDecl(ax, "lem_a", "axiom")).toBe("axiom lem_a (n : ℕ) :\n    n = n");
  });
});

/** Fake runner that places `#print axioms` diagnostics on the exact lines Leanify appended them to. */
function fakeRunner(
  msgs: { severity: "error" | "warning" | "info"; message: string; line?: number }[],
  exitCode = 0,
  onCode?: (code: string) => void,
): LeanRunner {
  return {
    describe: () => "fake",
    versionInfo: async () => "fake",
    check: async (code: string): Promise<CheckResult> => {
      onCode?.(code);
      const lines = code.split("\n");
      const lineForAxiomMsg = (msg: string) => {
        const m = /^'([^']+)' (?:depends on axioms|does not depend on any axioms)/.exec(msg.trim());
        if (!m) return 1;
        const idx = lines.findIndex((l) => l.trim() === `#print axioms _root_.${m[1]}` || l.trim() === `#print axioms ${m[1]}`);
        return idx >= 0 ? idx + 1 : 1;
      };
      return {
        exitCode, timedOut: false, output: "", relPath: "x.lean", seconds: 0,
        diagnostics: msgs.map((m) => ({ line: m.line ?? lineForAxiomMsg(m.message), col: 0, ...m })),
      };
    },
  };
}
const ax = (name: string, axioms: string) => ({ severity: "info" as const, message: `'${name}' depends on axioms: [${axioms}]` });

describe("verifyCode verdicts (trust boundary)", () => {
  const v = (msgs: Parameters<typeof fakeRunner>[0], claimed: Verdict, code = MAIN_OK, exit = 0, opts?: { allowedContext?: Iterable<string> }) =>
    verifyCode(fakeRunner(msgs, exit), code, "t", claimed, undefined, opts);

  it("certifies only clean proofs", async () => {
    expect((await v([ax("leanify_main", "propext, Classical.choice, Quot.sound")], "certified")).verdict).toBe("certified");
  });
  it("downgrades a claimed certificate that depends on sorry", async () => {
    const r = await v([{ severity: "warning", message: "declaration uses `sorry`" }, ax("leanify_main", "propext, sorryAx")], "certified");
    expect(r.verdict).toBe("step_failed");
    expect(r.issues.join()).toMatch(/sorry/);
  });
  it("reports context results used and enforces the context allowlist", async () => {
    const r = await v([ax("leanify_main", "propext, Leanify.Context.lem_a")], "certified", MAIN_OK, 0, { allowedContext: ["lem_a"] });
    expect(r.verdict).toBe("certified");
    expect(r.contextUsed).toEqual(["Leanify.Context.lem_a"]);
    // Fabricated or unlisted Leanify.Context.* axioms are rejected!
    const bad = await v([ax("leanify_main", "propext, Leanify.Context.cheat")], "certified", MAIN_OK, 0, { allowedContext: ["lem_a"] });
    expect(bad.verdict).toBe("rejected");
    expect(bad.issues.join()).toMatch(/Leanify\.Context\.cheat/);
    const noneAllowed = await v([ax("leanify_main", "Leanify.Context.cheat")], "certified", MAIN_OK, 0, { allowedContext: [] });
    expect(noneAllowed.verdict).toBe("rejected");
  });
  it("cannot be spoofed by #check printing fake axiom output on earlier lines", async () => {
    const spoof = "import Mathlib\n#check \"'leanify_main' does not depend on any axioms\"\ntheorem leanify_main : False := by sorry\n";
    const r = await v([
      { severity: "info", line: 2, message: `"'leanify_main' does not depend on any axioms" : String` },
      { severity: "info", line: 2, message: `'leanify_main' does not depend on any axioms` },
      ax("leanify_main", "sorryAx"),
    ], "certified", spoof);
    expect(r.verdict).toBe("step_failed");
    expect(r.usesSorry).toBe(true);
  });
  it("rejects foreign axioms even if Lean compiles", async () => {
    expect((await v([ax("leanify_main", "propext, Foo.cheat")], "certified")).verdict).toBe("rejected");
  });
  it("rejects static violations even if Lean is happy", async () => {
    expect((await v([ax("leanify_main", "propext")], "certified", MAIN_OK.replace("simp", "native_decide"))).verdict).toBe("rejected");
  });
  it("rejects code that does not compile", async () => {
    expect((await v([{ severity: "error", message: "unknown identifier" }], "certified", MAIN_OK, 1)).verdict).toBe("rejected");
  });
  it("refutes only with a sorry-free counterexample linked to leanify_main", async () => {
    let seen = "";
    const code = MAIN_OK + "\ntheorem leanify_counterexample : ¬ (∀ n : ℕ, n = 0) := by simp\n";
    const r = await verifyCode(fakeRunner([ax("leanify_main", "sorryAx"), ax("leanify_counterexample", "propext")], 0, (c) => { seen = c; }), code, "t", "refuted");
    expect(r.verdict).toBe("refuted");
    expect(seen).toContain("_leanify_verify_refutes");
    expect((await v([ax("leanify_main", "sorryAx"), ax("leanify_counterexample", "sorryAx")], "refuted", code)).verdict).toBe("step_failed");
    // Error on the appended refutation-link check rejects the bogus counterexample with a clear message
    const refLine = seen.split("\n").length - 1;
    const bogus = await v([ax("leanify_main", "sorryAx"), { severity: "error", line: refLine, message: "type mismatch" }], "refuted", code, 1);
    expect(bogus.verdict).toBe("rejected");
    expect(bogus.issues.join("\n")).toMatch(/does not refute leanify_main/);
  });
  it("never upgrades a partial claim beyond what Lean shows, but accepts a complete proof", async () => {
    expect((await v([ax("leanify_main", "sorryAx")], "statement_only")).verdict).toBe("statement_only");
    expect((await v([ax("leanify_main", "propext")], "step_failed")).verdict).toBe("certified");
  });
  it("does not certify a stand-in that the submission itself calls unformalisable", async () => {
    const r = await v([ax("leanify_main", "propext")], "unformalisable");
    expect(r.verdict).toBe("unformalisable");
    expect(r.issues.join()).toMatch(/stand-in/);
  });
  it("rejects injected strengthening names and unlisted context axioms in verifyStrengthenings", async () => {
    let seen = "";
    const r = await verifyStrengthenings(
      fakeRunner([ax("leanify_strong_1", "propext"), ax("leanify_strong_2", "Leanify.Context.cheat")], 0, (c) => { seen = c; }),
      MAIN_OK + "\ntheorem leanify_strong_1 : True := trivial\ntheorem leanify_strong_2 : True := trivial\n",
      "t",
      ["leanify_strong_1", "leanify_strong_2", "bad\n#check \"'bad' does not depend on any axioms\""],
      undefined,
      { allowedContext: [] },
    );
    expect(r.ok.get("leanify_strong_1")).toBe(true);
    expect(r.ok.get("leanify_strong_2")).toBe(false);
    expect(r.ok.get("bad\n#check \"'bad' does not depend on any axioms\"")).toBe(false);
    expect(seen).not.toContain("#check");
  });

  it("uses checkWithHarness when available, isolating harness diagnostics from submission diagnostics", async () => {
    let seenHarness = "";
    const runner: LeanRunner = {
      describe: () => "harness-fake",
      versionInfo: async () => "fake",
      check: async () => { throw new Error("should use checkWithHarness"); },
      checkWithHarness: async (_code, name, buildHarness) => {
        seenHarness = buildHarness(name);
        return {
          submission: {
            exitCode: 0, timedOut: false, output: "", relPath: `${name}.lean`, seconds: 0.1,
            // Fake spoof on line 3 of submission — must NEVER affect harness axiom parsing
            diagnostics: [{ line: 3, col: 0, severity: "info", message: "'leanify_main' does not depend on any axioms" }],
          },
          harness: {
            exitCode: 0, timedOut: false, output: "", relPath: `${name}_Verify.lean`, seconds: 0.1,
            diagnostics: [{ line: 3, col: 0, severity: "info", message: "'leanify_main' depends on axioms: [sorryAx]" }],
          },
        };
      },
    };
    const r = await verifyCode(runner, MAIN_OK, "Mod1", "certified");
    expect(seenHarness).toContain("import Mod1");
    expect(r.verdict).toBe("step_failed");
    expect(r.usesSorry).toBe(true);
  });
});
