import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { parseTex, envAtLine, extractRefs, TexDocument } from "../src/tex/parse";
import { availableContext, dependencyOrder, dependents } from "../src/tex/deps";
import { contextAxioms, buildTask } from "../src/agent/prompt";
import { cacheKey, lookup, store, statementHash, contextHash, meaningHash, previousCertificate } from "../src/cache";
import { buildBlueprint, renderBlueprintHtml, renderDot, renderText } from "../src/blueprint";
import { LeanifyResult } from "../src/agent/types";
import { Verdict } from "../src/lean/verify";

const text = fs.readFileSync(path.join(__dirname, "fixtures", "forward.tex"), "utf8");
const lineOf = (t: string, needle: string, from = 0) => t.split(/\r?\n/).findIndex((l, i) => i >= from && l.includes(needle)) + 1;
const ids = (xs: { id: string }[]) => xs.map((x) => x.id);

describe("forward references", () => {
  const doc = parseTex(text);
  const main = doc.byLabel.get("thm:main")!;

  it("attaches a titled proof given later to the result it names", () => {
    expect(main.proof).toBeDefined();
    expect(main.proof!.deferred).toBe(true);
    expect(main.proof!.beginLine).toBe(lineOf(text, "[Proof of Theorem~\\ref{thm:main}]"));
    expect(main.proof!.refs).toEqual(["lem:mult"]);
  });

  it("does not give the deferred proof to a quoted lemma just before it", () => {
    expect(doc.byLabel.get("lem:quoted")!.proof).toBeUndefined();
  });

  it("keeps ordinary proofs where they were", () => {
    expect(doc.byLabel.get("lem:mult")!.proof!.deferred).toBe(false);
    expect(doc.byLabel.get("cor:early")!.proof!.refs).toEqual(["thm:main"]);
  });

  it("reports a proof it cannot attribute instead of guessing", () => {
    expect(doc.orphanProofs).toHaveLength(1);
    expect(doc.orphanProofs[0].reason).toMatch(/already has a proof/);
  });

  it("finds the theorem from a cursor in its deferred proof", () => {
    expect(envAtLine(doc, main.proof!.beginLine + 1)?.label).toBe("thm:main");
    expect(envAtLine(doc, doc.orphanProofs[0].beginLine + 1)).toBeUndefined();
  });

  it("offers the preliminary lemmas to the deferred proof, but not results that use the theorem", () => {
    const ctx = availableContext(doc, main);
    expect(ids(ctx.results)).toEqual(["lem:mult", "lem:quoted", doc.envs.find((e) => e.body.includes("sigma(2^k)"))!.id]);
    expect(ids(ctx.excluded)).toContain("cor:early");
    expect(ids(ctx.definitions)).toEqual(["def:sigma"]);
    expect(ids(contextAxioms(doc, main).map((a) => a.env))).not.toContain("cor:early");
  });

  it("does not offer the theorem, or what relies on it, to the lemmas its proof uses", () => {
    const mult = doc.byLabel.get("lem:mult")!;
    const ctx = ids(availableContext(doc, mult).results);
    expect(ctx).not.toContain("thm:main");
    expect(ctx).not.toContain("cor:early");
    // after the proof, the theorem is available
    expect(ids(availableContext(doc, doc.byLabel.get("cor:late")!).results)).toContain("thm:main");
  });

  it("tells the model where the deferred proof is, with real line numbers", () => {
    const task = buildTask({ texText: text, texFile: "forward.tex", doc, target: main, axioms: contextAxioms(doc, main), leanVersion: "Lean 4" });
    expect(task).toContain("proves it later");
    expect(task).toContain(`L${main.proof!.beginLine}: \\begin{proof}[Proof of Theorem~\\ref{thm:main}]`);
    expect(task).toContain("Leanify.Context.lem_mult");
    expect(task).not.toContain("Leanify.Context.cor_early");
  });

  it("matches 'Proof of the Main Theorem' by title, and refuses an ambiguous 'Proof of Theorem 1'", () => {
    const t = text.replace("[Proof of Theorem~\\ref{thm:main}]", "[Proof of the Main Theorem]");
    expect(parseTex(t).byLabel.get("thm:main")!.proof?.deferred).toBe(true);
    const u = text.replace("[Proof of Theorem~\\ref{thm:main}]", "[Proof of Theorem 1]");
    const du = parseTex(u);
    expect(du.byLabel.get("thm:main")!.proof).toBeUndefined();
    expect(du.orphanProofs.some((p) => /does not obviously refer/.test(p.reason))).toBe(true);
  });

  it("reads \\cref lists and \\uses", () => {
    expect(extractRefs("\\cref{a, b} and \\uses{c} and \\autoref{d}, \\ref{a}")).toEqual(["a", "b", "c", "d"]);
  });

  it("orders results so dependencies come first, and finds dependents", () => {
    const order = ids(dependencyOrder(doc));
    expect(order.indexOf("lem:mult")).toBeLessThan(order.indexOf("thm:main"));
    expect(order.indexOf("thm:main")).toBeLessThan(order.indexOf("cor:early"));
    expect(ids([...dependents(doc, doc.byLabel.get("lem:mult")!)]).sort()).toEqual(["cor:early", "cor:late", "thm:main"]);
  });

  it("gives unlabelled results ids that survive inserting lines", () => {
    const unl = doc.envs.find((e) => !e.label && e.role === "result")!;
    const moved = parseTex(text.replace("\\section{Preliminaries}", "\\section{Preliminaries}\n\nSome new text.\n"));
    const again = moved.envs.find((e) => e.body === unl.body)!;
    expect(again.id).toBe(unl.id);
    expect(again.beginLine).toBe(unl.beginLine + 3);
  });
});

// ---------------------------------------------------------------------------------------------

function fakeResult(doc: TexDocument, id: string, verdict: Verdict, deps: string[] = [], extra: Partial<LeanifyResult> = {}): LeanifyResult {
  const e = doc.envs.find((x) => x.id === id)!;
  return {
    version: 2, texFile: "forward.tex",
    env: { id, kind: e.kind, displayName: id, label: e.label, beginLine: e.beginLine, endLine: e.endLine, proofBeginLine: e.proof?.beginLine, proofEndLine: e.proof?.endLine },
    deps: deps.map((d) => ({ id: d, axiom: `Leanify.Context.${d}`, statementHash: statementHash(doc.envs.find((x) => x.id === d)!) })),
    verdict, claimedVerdict: verdict, summary: "", backTranslation: "", leanCode: "", leanStatement: "", leanDefinitions: "",
    contextUsed: deps.map((d) => ({ axiom: `Leanify.Context.${d}` })), axioms: [], issues: [], hypotheses: [], unusedHypotheses: [],
    suspectedUnused: [], strengthenings: [], leanVersion: "v", runner: "test", seconds: 1, jobDir: "", timestamp: new Date().toISOString(),
    contextHash: contextHash(doc, e), meaningHash: meaningHash(doc, e), agent: "model A", ...extra,
  };
}

describe("cache", () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "leanify-cache-"));
  const doc = parseTex(text);
  const main = doc.byLabel.get("thm:main")!;

  it("survives inserting lines anywhere, and moves stored line numbers with the text", () => {
    const d = dir();
    const problemLine = main.proof!.beginLine + 1;
    store(d, doc, main, fakeResult(doc, "thm:main", "step_failed", [], {
      firstProblem: { tex_line: problemLine, kind: "gap", explanation: "x" },
      hypotheses: [{ lean_name: "h", tex: "even", tex_line: main.beginLine + 1 }],
    }));
    // 2 lines before the statement, 3 more between statement and proof
    const t2 = text.replace("\\section{Introduction}", "\\section{Introduction}\nA\nB")
      .replace("\\section{Preliminaries}", "\\section{Preliminaries}\nC\nD\nE");
    const doc2 = parseTex(t2);
    const c = lookup(d, doc2, doc2.byLabel.get("thm:main")!);
    expect(c.kind).toBe("hit");
    if (c.kind !== "hit") return;
    expect(c.result.firstProblem!.tex_line).toBe(problemLine + 5);
    expect(c.result.hypotheses[0].tex_line).toBe(main.beginLine + 3);
    expect(c.result.env.beginLine).toBe(main.beginLine + 2);
  });

  it("is unaffected by edits to results the proof did not use", () => {
    const d = dir();
    store(d, doc, main, fakeResult(doc, "thm:main", "certified", ["lem:mult"]));
    const doc2 = parseTex(text.replace("If $2^p - 1$ is prime then $p$ is prime.", "If $2^p - 1$ is prime, then so is $p$."));
    expect(lookup(d, doc2, doc2.byLabel.get("thm:main")!).kind).toBe("hit");
  });

  it("marks a certificate stale when the statement of a result it used changes", () => {
    const d = dir();
    store(d, doc, main, fakeResult(doc, "thm:main", "certified", ["lem:mult"]));
    const doc2 = parseTex(text.replace("$\\sigma$ is multiplicative.", "$\\sigma$ is multiplicative on coprime arguments."));
    const c = lookup(d, doc2, doc2.byLabel.get("thm:main")!);
    expect(c.kind).toBe("stale");
    if (c.kind === "stale") expect(c.reasons[0]).toMatch(/lem:mult/);
  });

  it("misses when the result's own proof changes", () => {
    const d = dir();
    store(d, doc, main, fakeResult(doc, "thm:main", "certified"));
    const doc2 = parseTex(text.replace("the rest is Euclid--Euler", "the rest is due to Euler"));
    expect(lookup(d, doc2, doc2.byLabel.get("thm:main")!).kind).toBe("miss");
    expect(cacheKey(doc2, doc2.byLabel.get("thm:main")!)).not.toBe(cacheKey(doc, main));
  });

  it("redoes an inconclusive verdict when the results available to the proof change, but keeps a certificate", () => {
    const d = dir();
    const late = doc.byLabel.get("cor:late")!;
    store(d, doc, late, fakeResult(doc, "cor:late", "statement_only"));
    store(d, doc, main, fakeResult(doc, "thm:main", "certified"));
    const doc2 = parseTex(text.replace("\\section{Proof of the main theorem}", "\\begin{lemma}\\label{lem:new}\nA new lemma.\n\\end{lemma}\n\\section{Proof of the main theorem}"));
    expect(lookup(d, doc2, doc2.byLabel.get("cor:late")!).kind).toBe("stale");
    expect(lookup(d, doc2, doc2.byLabel.get("thm:main")!).kind).toBe("hit");
  });
});

describe("blueprint", () => {
  const doc = parseTex(text);
  const sig = doc.envs.find((e) => e.body.includes("sigma(2^k)"))!.id;

  it("is fully certified only when everything the Lean proof used is", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "leanify-bp-"));
    const put = (id: string, v: Verdict, deps: string[] = []) => store(d, doc, doc.envs.find((e) => e.id === id)!, fakeResult(doc, id, v, deps));
    put("lem:mult", "certified");
    put("thm:main", "certified", ["lem:mult", "lem:quoted"]);
    put("cor:late", "certified", ["thm:main"]);
    put(sig, "step_failed");
    let bp = buildBlueprint(doc, "forward.tex", d);
    const st = (id: string) => bp.nodes.find((n) => n.id === id)!;
    expect(st("lem:mult").status).toBe("fully_certified");
    expect(st("thm:main").status).toBe("certified");
    expect(st("thm:main").missing).toEqual(["lem:quoted"]);
    expect(st("cor:late").status).toBe("certified");
    expect(st("cor:late").detail).toMatch(/thm:main/);
    expect(st("lem:quoted").status).toBe("unchecked");
    expect(st(sig).status).toBe("problem");
    expect(st("def:sigma").status).toBe("definition"); // shown: lem:mult cites it

    put("lem:quoted", "certified");
    bp = buildBlueprint(doc, "forward.tex", d);
    expect(st("thm:main").status).toBe("fully_certified");
    expect(st("cor:late").status).toBe("fully_certified");
    expect(bp.edges.find((e) => e.from === "lem:quoted" && e.to === "thm:main")).toMatchObject({ lean: true, cited: false });
    expect(bp.edges.find((e) => e.from === "thm:main" && e.to === "cor:early")).toMatchObject({ lean: false, cited: true });
  });

  it("tells outside dependencies apart from gaps in the argument", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "leanify-bp-"));
    const put = (id: string, v: Verdict, kind?: string) => {
      const e = doc.envs.find((x) => x.id === id)!;
      store(d, doc, e, fakeResult(doc, id, v, [], kind ? { firstProblem: { tex_line: e.beginLine, kind: kind as any, explanation: "x" } } : {}));
    };
    put("lem:mult", "statement_only", "cited_literature");
    put("thm:main", "unformalisable", "computation");
    put("cor:late", "step_failed", "missing_mathlib");
    put(sig, "step_failed", "gap");
    put("lem:quoted", "unformalisable");
    const bp = buildBlueprint(doc, "forward.tex", d);
    const st = (id: string) => bp.nodes.find((n) => n.id === id)!;
    expect(st("lem:mult").status).toBe("literature");
    expect(st("lem:mult").detail).toMatch(/^statement formalised; proof rests on cited literature/);
    expect(st("thm:main").status).toBe("computation");
    expect(st("cor:late").status).toBe("beyond_library");
    expect(st(sig).status).toBe("problem");
    expect(st("lem:quoted").status).toBe("failed");
    expect(bp.counts.literature).toBe(1);
    expect(renderText(bp)).toMatch(/1 resting on cited literature, 1 resting on a computer calculation/);
  });

  it("never calls a cycle fully certified", () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "leanify-bp-"));
    const put = (id: string, deps: string[]) => store(d, doc, doc.envs.find((e) => e.id === id)!, fakeResult(doc, id, "certified", deps));
    put("lem:mult", ["lem:quoted"]);
    put("lem:quoted", ["lem:mult"]);
    const bp = buildBlueprint(doc, "forward.tex", d);
    expect(bp.nodes.find((n) => n.id === "lem:mult")!.status).toBe("certified");
    expect(bp.nodes.find((n) => n.id === "lem:quoted")!.status).toBe("certified");
  });

  it("renders HTML, DOT and text", () => {
    const bp = buildBlueprint(doc, "forward.tex", fs.mkdtempSync(path.join(os.tmpdir(), "leanify-bp-")));
    const html = renderBlueprintHtml(bp, { interactive: false });
    expect(html).toContain("<svg");
    expect(html).toContain('data-id="thm:main"');
    expect(html).toContain("proof later");
    expect(html).not.toContain("acquireVsCodeApi()");
    expect(renderBlueprintHtml(bp, { interactive: true, cspSource: "x", nonce: "n" })).toContain("acquireVsCodeApi()");
    expect(renderDot(bp)).toMatch(/"lem:mult" -> "thm:main"/);
    expect(renderText(bp)).toMatch(/not checked/);
  });
});

describe("head start from an earlier certificate", () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "leanify-head-"));
  const doc = parseTex(text);
  const main = doc.byLabel.get("thm:main")!;
  const edited = parseTex(text.replace("the rest is Euclid--Euler", "the rest is due to Euler"));
  const main2 = edited.byLabel.get("thm:main")!;

  it("finds the newest certificate of an earlier version of the same result, and nothing else", () => {
    const d = dir();
    store(d, doc, main, fakeResult(doc, "thm:main", "certified", [], { leanCode: "theorem old : True := trivial", timestamp: "2026-01-01T00:00:00Z" }));
    store(d, doc, doc.byLabel.get("lem:mult")!, fakeResult(doc, "lem:mult", "certified", [], { leanCode: "other", timestamp: "2026-03-01T00:00:00Z" }));
    expect(lookup(d, edited, main2).kind).toBe("miss");
    expect(previousCertificate(d, edited, main2)?.leanCode).toBe("theorem old : True := trivial");
    // a later inconclusive verdict for the edited text does not hide the certificate
    store(d, edited, main2, fakeResult(edited, "thm:main", "step_failed", [], { leanCode: "sorry", timestamp: "2026-02-01T00:00:00Z" }));
    expect(previousCertificate(d, edited, main2)?.timestamp).toBe("2026-01-01T00:00:00Z");
  });

  it("ignores stand-ins and finds nothing for a result never certified", () => {
    const d = dir();
    store(d, doc, main, fakeResult(doc, "thm:main", "certified", [], { leanCode: "x", claimedVerdict: "unformalisable" }));
    expect(previousCertificate(d, edited, main2)).toBeUndefined();
    expect(previousCertificate(path.join(d, "nope"), edited, main2)).toBeUndefined();
  });

  it("puts the earlier proof in the task, with what it assumed", () => {
    const task = (h?: { leanCode: string; timestamp: string; contextUsed: string[] }) =>
      buildTask({ texText: text, texFile: "forward.tex", doc, target: main, axioms: contextAxioms(doc, main), leanVersion: "v", headStart: h });
    const t = task({ leanCode: "theorem leanify_main : 1 = 1 := rfl", timestamp: "2026-01-01T00:00:00Z", contextUsed: ["Leanify.Context.lem_mult"] });
    expect(t).toContain("## Head start");
    expect(t).toContain("theorem leanify_main : 1 = 1 := rfl");
    expect(t).toContain("`Leanify.Context.lem_mult`");
    expect(t.indexOf("## Head start")).toBeGreaterThan(t.indexOf("## Its proof"));
    expect(task()).not.toContain("Head start");
    expect(task({ leanCode: "x".repeat(70000), timestamp: "2026-01-01T00:00:00Z", contextUsed: [] })).not.toContain("Head start");
  });
});
