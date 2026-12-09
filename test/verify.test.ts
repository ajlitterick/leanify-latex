import { describe, it, expect } from "vitest";
import { staticCheck, stripLeanComments, dropHypothesis, disableAutoImplicit, mainBinderNames, verifyCode, Verdict } from "../src/lean/verify";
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
});

describe("hypothesis surgery", () => {
  const code = `import Mathlib

theorem leanify_main {α : Type*} [Fintype α] (n m : ℕ) (hn : 3 ≤ n) (hodd : Odd n)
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

/** Fake runner that returns canned Lean messages, to test the verdict logic. */
function fakeRunner(msgs: { severity: "error" | "warning" | "info"; message: string; line?: number }[], exitCode = 0): LeanRunner {
  return {
    describe: () => "fake",
    versionInfo: async () => "fake",
    check: async (): Promise<CheckResult> => ({
      exitCode, timedOut: false, output: "", relPath: "x.lean", seconds: 0,
      diagnostics: msgs.map((m) => ({ line: m.line ?? 1, col: 0, ...m })),
    }),
  };
}
const ax = (name: string, axioms: string) => ({ severity: "info" as const, message: `'${name}' depends on axioms: [${axioms}]` });

describe("verifyCode verdicts (trust boundary)", () => {
  const v = (msgs: Parameters<typeof fakeRunner>[0], claimed: Verdict, code = MAIN_OK, exit = 0) =>
    verifyCode(fakeRunner(msgs, exit), code, "t", claimed);

  it("certifies only clean proofs", async () => {
    expect((await v([ax("leanify_main", "propext, Classical.choice, Quot.sound")], "certified")).verdict).toBe("certified");
  });
  it("downgrades a claimed certificate that depends on sorry", async () => {
    const r = await v([{ severity: "warning", message: "declaration uses `sorry`" }, ax("leanify_main", "propext, sorryAx")], "certified");
    expect(r.verdict).toBe("step_failed");
    expect(r.issues.join()).toMatch(/sorry/);
  });
  it("reports context results used", async () => {
    const r = await v([ax("leanify_main", "propext, Leanify.Context.lem_a")], "certified");
    expect(r.verdict).toBe("certified");
    expect(r.contextUsed).toEqual(["Leanify.Context.lem_a"]);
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
  it("refutes only with a sorry-free counterexample", async () => {
    const code = MAIN_OK + "\ntheorem leanify_counterexample : ¬ (∀ n : ℕ, n = 0) := by simp\n";
    expect((await v([ax("leanify_main", "sorryAx"), ax("leanify_counterexample", "propext")], "refuted", code)).verdict).toBe("refuted");
    expect((await v([ax("leanify_main", "sorryAx"), ax("leanify_counterexample", "sorryAx")], "refuted", code)).verdict).toBe("step_failed");
  });
  it("never upgrades a partial claim beyond what Lean shows, but accepts a complete proof", async () => {
    expect((await v([ax("leanify_main", "sorryAx")], "statement_only")).verdict).toBe("statement_only");
    expect((await v([ax("leanify_main", "propext")], "step_failed")).verdict).toBe("certified");
  });
});
