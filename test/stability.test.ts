// Run-to-run stability: best partial attempts as head starts, frozen statements, and search that
// ranks by words matched instead of requiring all of them.

import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { parseTex, TexDocument } from "../src/tex/parse";
import { contextAxioms, buildTask } from "../src/agent/prompt";
import { contextHash, meaningHash, partialScore, readBestPartial, storeBestPartial } from "../src/cache";
import { LeanifyResult, JobFile } from "../src/agent/types";
import { Verdict } from "../src/lean/verify";
import { countSorries, normLean } from "../src/lean/decls";
import { frozenFor, frozenMismatch, makeFrozen, readFrozen, removeFrozen, writeFrozen } from "../src/frozen";
import { ToolHost } from "../src/agent/toolHost";
import { defaultConfig } from "../src/config";
import { LeanRunner } from "../src/lean/runner";
import { buildLibraryIndex, formatHits, searchIndex, searchWords } from "../src/lean/librarySearch";

const text = fs.readFileSync(path.join(__dirname, "fixtures", "forward.tex"), "utf8");
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

function fake(doc: TexDocument, id: string, verdict: Verdict, extra: Partial<LeanifyResult> = {}): LeanifyResult {
  const e = doc.envs.find((x) => x.id === id)!;
  return {
    version: 2, texFile: "forward.tex",
    env: { id, kind: e.kind, displayName: id, label: e.label, beginLine: e.beginLine, endLine: e.endLine },
    deps: [], verdict, claimedVerdict: verdict, summary: "", backTranslation: "", leanCode: "", leanStatement: "", leanDefinitions: "",
    contextUsed: [], axioms: [], issues: [], hypotheses: [], unusedHypotheses: [], suspectedUnused: [], strengthenings: [],
    leanVersion: "v", runner: "test", seconds: 1, jobDir: "", timestamp: new Date().toISOString(),
    contextHash: contextHash(doc, e), meaningHash: meaningHash(doc, e), agent: "model A", ...extra,
  };
}

const STMT = "theorem leanify_main (n : ℕ) (h : 0 < n) : S n = n ^ 2";
const DEF = "def S (n : ℕ) : ℕ :=\n  ∑ i ∈ Finset.range n, (2 * i + 1)";
const file = (body: string, stmt = STMT, def = DEF) => `import Mathlib\n\n${def}\n\n-- the main result\n${stmt} := by\n${body}\n`;

describe("sorry counting and normalisation", () => {
  it("ignores comments and strings", () => {
    expect(countSorries("theorem x : True := by\n  sorry -- not a sorry\n  /- sorry -/\n  exact sorry")).toBe(2);
    expect(countSorries("def sorryless := 1")).toBe(0);
    expect(normLean("theorem a  -- tex:L3\n  (h : P) :\n  Q")).toBe("theorem a (h : P) : Q");
  });
});

describe("best partial attempt", () => {
  const doc = parseTex(text);
  const at = (verdict: Verdict, sorries: number, ts: string, stmt = STMT) => fake(doc, "thm:main", verdict, {
    leanCode: file(Array.from({ length: sorries }, () => "  have : True := by sorry").join("\n") + "\n  sorry", stmt),
    leanStatement: stmt, timestamp: ts,
  });

  it("keeps the attempt with most progress, not the newest", () => {
    const d = tmp("leanify-partial-");
    expect(storeBestPartial(d, at("step_failed", 1, "2026-01-01T00:00:00Z"))).toBe(true);   // 2 sorries
    expect(storeBestPartial(d, at("step_failed", 3, "2026-01-02T00:00:00Z"))).toBe(false);  // 4 sorries: worse
    expect(storeBestPartial(d, at("statement_only", 0, "2026-01-03T00:00:00Z"))).toBe(false); // bare statement: worse
    expect(readBestPartial(d, "thm:main")?.timestamp).toBe("2026-01-01T00:00:00Z");
    expect(storeBestPartial(d, at("step_failed", 1, "2026-01-04T00:00:00Z"))).toBe(true);   // as good and newer
    expect(readBestPartial(d, "thm:main")?.timestamp).toBe("2026-01-04T00:00:00Z");
    expect(partialScore(at("step_failed", 0, "x"))).toBeGreaterThan(partialScore(at("step_failed", 2, "x")));
  });

  it("stores only compiled partial attempts", () => {
    const d = tmp("leanify-partial-");
    expect(storeBestPartial(d, fake(doc, "thm:main", "certified", { leanCode: file("  rfl") }))).toBe(false);
    expect(storeBestPartial(d, fake(doc, "thm:main", "rejected", { leanCode: file("  sorry") }))).toBe(false);
    expect(storeBestPartial(d, fake(doc, "thm:main", "step_failed", { leanCode: "" }))).toBe(false);
    expect(readBestPartial(d, "thm:main")).toBeUndefined();
  });

  it("with a frozen statement, keeps only attempts that use it, replacing one that does not", () => {
    const d = tmp("leanify-partial-");
    const other = "theorem leanify_main (n : ℕ) : S n = n ^ 2";
    storeBestPartial(d, at("step_failed", 0, "2026-01-01T00:00:00Z", other));                // 1 sorry, other statement
    expect(storeBestPartial(d, at("step_failed", 2, "2026-01-02T00:00:00Z", other), STMT)).toBe(false);
    expect(storeBestPartial(d, at("step_failed", 2, "2026-01-02T00:00:00Z"), STMT)).toBe(true); // worse score, but frozen
    expect(readBestPartial(d, "thm:main")?.leanStatement).toBe(STMT);
  });

  it("is offered in the task as an incomplete head start", () => {
    const main = doc.byLabel.get("thm:main")!;
    const t = buildTask({ texText: text, texFile: "forward.tex", doc, target: main, axioms: contextAxioms(doc, main), leanVersion: "v",
      headStart: { kind: "partial", leanCode: file("  sorry"), timestamp: "2026-01-01T00:00:00Z", contextUsed: [], sorries: 1, stoppedAt: "line 9 (gap): no reason" } });
    expect(t).toContain("## Head start: the best earlier attempt (incomplete)");
    expect(t).toContain("with 1 `sorry` left");
    expect(t).toContain("line 9 (gap): no reason");
    expect(t).not.toContain("with no `sorry`, for an earlier version");
  });
});

describe("frozen statements", () => {
  const doc = parseTex(text);
  const main = doc.byLabel.get("thm:main")!;
  const edited = parseTex(text.replace(/\\begin\{theorem\}([^]*?)\\label\{thm:main\}/, (m) => m + " Moreover"));

  it("is built from an accepted file and stored per result", () => {
    const w = tmp("leanify-frozen-");
    const f = makeFrozen(main, file("  sorry"), "for all n > 0 ...", "2026-01-01T00:00:00Z")!;
    expect(f.leanStatement).toBe(STMT);
    expect(f.leanDefinitions).toEqual([DEF]);
    expect(makeFrozen(main, "theorem other : True := trivial", "", "")).toBeUndefined();
    const p = writeFrozen(w, f);
    expect(path.basename(p)).not.toContain(":");              // Windows-legal file name for `thm:main`
    expect(readFrozen(w, "thm:main")?.leanStatement).toBe(STMT);
    expect(frozenFor(w, main).frozen).toBeDefined();
    expect(removeFrozen(w, "thm:main")).toBe(true);
    expect(frozenFor(w, main)).toEqual({});
  });

  it("is ignored once the LaTeX statement changes", () => {
    const w = tmp("leanify-frozen-");
    writeFrozen(w, makeFrozen(main, file("  sorry"), "", "x")!);
    const main2 = edited.byLabel.get("thm:main")!;
    expect(main2.body).not.toBe(main.body);
    const r = frozenFor(w, main2);
    expect(r.frozen).toBeUndefined();
    expect(r.outdated).toBeDefined();
  });

  it("accepts a different proof and layout, and flags a changed statement or definition", () => {
    const f = makeFrozen(main, file("  sorry"), "", "x")!;
    expect(frozenMismatch(file("  simp [S]\n  ring"), f)).toEqual([]);
    expect(frozenMismatch(file("  rfl", "theorem leanify_main (n : ℕ)  -- tex:L5\n    (h : 0 < n) :\n    S n = n ^ 2"), f)).toEqual([]);
    expect(frozenMismatch(file("  rfl", "theorem leanify_main (n : ℕ) : S n = n ^ 2"), f)).toEqual(["the statement of `leanify_main` differs from the frozen statement"]);
    expect(frozenMismatch(file("  rfl", STMT, "def S (n : ℕ) : ℕ := n ^ 2"), f)[0]).toMatch(/frozen definition `def S/);
  });

  it("is enforced at submit, before Lean runs", async () => {
    const jobDir = tmp("leanify-job-");
    const f = makeFrozen(main, file("  sorry"), "", "x")!;
    const job: JobFile = { id: "J1", mode: "main", runner: defaultConfig.runner, contextAxioms: [], maxRejections: 3,
      frozen: { leanStatement: f.leanStatement, leanDefinitions: f.leanDefinitions } };
    const runner = { check: async () => { throw new Error("must not compile"); } } as unknown as LeanRunner;
    const r = await new ToolHost(jobDir, job, runner).call("submit", {
      verdict: "step_failed", lean_code: file("  sorry", "theorem leanify_main (n : ℕ) : S n = n ^ 2"), back_translation: "x", summary: "x",
    });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/froze the statement/);
  });

  it("is put in the task verbatim", () => {
    const t = buildTask({ texText: text, texFile: "forward.tex", doc, target: main, axioms: contextAxioms(doc, main), leanVersion: "v",
      frozen: { leanStatement: STMT, leanDefinitions: [DEF], backTranslation: "for all n > 0", frozenAt: "2026-01-01T00:00:00Z" } });
    expect(t).toContain("## Frozen statement: use it verbatim");
    expect(t).toContain(`${DEF}\n\n${STMT} := by\n  sorry`);
  });
});

describe("library search ranking", () => {
  const LIB = `namespace L

/-- Lie algebra of the closed subscheme cut out by \`I\`. -/
def pointDerivationKill (I : Nat) : Nat := I

theorem pointDerivationKill_sup (I J : Nat) : pointDerivationKill (max I J) = max I J := rfl

theorem pointDerivationKill_anti (I J : Nat) (h : I ≤ J) : pointDerivationKill I ≤ pointDerivationKill J := h

theorem unrelated : True := trivial

end L
`;
  const index = () => {
    const d = tmp("leanify-lib-");
    fs.mkdirSync(path.join(d, "L"));
    fs.writeFileSync(path.join(d, "L", "Basic.lean"), LIB);
    return buildLibraryIndex([d], ["L"]);
  };

  it("finds a declaration that lacks one query word, after those that match all", () => {
    const r = searchIndex(index(), "pointDerivationKill sup inf");
    expect(r.complete).toBe(0);
    expect(r.hits[0].entry.name).toBe("L.pointDerivationKill_sup");
    expect(r.hits[0].missing).toEqual(["inf"]);
    expect(formatHits("pointDerivationKill sup inf", r)).toMatch(/0 declarations match every word .* more match some/);
    expect(formatHits("pointDerivationKill sup inf", r)).toContain("[matches 2/3 words; not: inf]");
    const full = searchIndex(index(), "pointDerivationKill sup");
    expect(full.complete).toBe(1);
    expect(full.hits[0].entry.name).toBe("L.pointDerivationKill_sup");
  });

  it("needs at least half the words of a long query, and drops filler words", () => {
    expect(searchWords("the kill of a sup = U")).toEqual(["kill", "sup", "u"]);
    expect(searchIndex(index(), "pointDerivationKill nonsense1 nonsense2 nonsense3").total).toBe(0);
    expect(searchIndex(index(), "zzz").total).toBe(0);
    expect(formatHits("zzz", searchIndex(index(), "zzz"))).toMatch(/^No declaration/);
  });
});
