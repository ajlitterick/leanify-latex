import { describe, it, expect, vi } from "vitest";
vi.mock("vscode", () => ({}));
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { parseTex } from "../src/tex/parse";
import { buildTask, contextAxioms, contextProse, notesFor } from "../src/agent/prompt";
import { lookup, store, meaningHash, contextHash } from "../src/cache";
import { buildBlueprint, renderDot, renderText } from "../src/blueprint";
import { renderResultHtml } from "../src/ui/resultView";
import { LeanifyResult } from "../src/agent/types";
import { Verdict } from "../src/lean/verify";

const text = fs.readFileSync(path.join(__dirname, "fixtures", "notation.tex"), "utf8");
const lineOf = (needle: string) => text.split(/\r?\n/).findIndex((l) => l.includes(needle)) + 1;

describe("author notes", () => {
  const doc = parseTex(text);
  const two = doc.byLabel.get("lem:two")!;

  it("reads preamble notes as paper-wide", () => {
    expect(doc.globalNotes.map((n) => n.text)).toEqual(["all numbers in this paper are natural numbers unless stated otherwise"]);
  });

  it("attaches a note to the result below it, merging consecutive note lines", () => {
    expect(two.notes).toHaveLength(1);
    expect(two.notes[0].line).toBe(lineOf("leanify: here"));
    expect(two.notes[0].text).toBe("here $\\mid$ is the reversed divisibility from line 11 so $a \\mid b$ means that b divides a");
    expect(doc.byLabel.get("lem:warm")!.notes).toEqual([]);
  });

  it("does not leak notes into the statement text", () => {
    expect(two.body).not.toContain("leanify");
  });

  it("reads disputes", () => {
    expect(doc.byLabel.get("thm:x")!.disputed?.text).toBe("the reversed notation makes this true");
    expect(doc.byLabel.get("thm:x")!.notes).toEqual([]);
  });

  it("treats (all) notes and notes above definitions as paper-wide", () => {
    const t = text.replace("\\section{Setting}", "\\section{Setting}\n% leanify(all): logarithms are to base 2\n\\begin{definition}\n% leanify: about the definition\nA thing.\n\\end{definition}");
    const d = parseTex(t);
    expect(d.globalNotes.map((n) => n.text)).toEqual([
      "all numbers in this paper are natural numbers unless stated otherwise", "logarithms are to base 2", "about the definition"]);
  });

  it("sends notes to the model, paper-wide first", () => {
    expect(notesFor(doc, two).map((n) => n.text.slice(0, 8))).toEqual(["all numb", "here $\\m"]);
    const task = buildTask({ texText: text, texFile: "n.tex", doc, target: two, axioms: contextAxioms(doc, two), leanVersion: "v" });
    expect(task).toContain("## Notes from the author");
    expect(task).toContain(`(line ${two.notes[0].line}) here $\\mid$ is the reversed`);
  });
});

describe("prose context", () => {
  const doc = parseTex(text);

  it("splits the body into paragraphs outside environments, and spots in-line definitions", () => {
    const defn = doc.prose.find((b) => b.lines.some((l) => l.includes("we write $a \\mid b$")))!;
    expect(defn.definitional).toBe(true);
    expect(defn.beginLine).toBe(lineOf("Throughout, $n$"));
    expect(doc.prose.find((b) => b.lines[0].includes("simple warm-up"))!.definitional).toBe(false);
    expect(doc.prose.some((b) => b.lines.join(" ").includes("leanify"))).toBe(false);
    expect(doc.prose.some((b) => b.lines.join(" ").includes("1$ divides everything"))).toBe(false); // proofs are not prose
  });

  it("sends the in-line definition and the paragraph just before the result, with line numbers", () => {
    const warm = doc.byLabel.get("lem:warm")!;
    const blocks = contextProse(doc, warm);
    expect(blocks.map((b) => b.beginLine)).toEqual([lineOf("\\section{Setting}"), lineOf("Throughout, $n$"), lineOf("simple warm-up")]);
    const task = buildTask({ texText: text, texFile: "n.tex", doc, target: warm, axioms: [], leanVersion: "v" });
    expect(task).toContain("## Text of the paper before this result");
    expect(task).toContain(`L${lineOf("we write")}: For natural numbers $a$ and $b$ we write $a \\mid b$ if $b$ divides $a$, so the`);
  });

  it("keeps far-away definitional paragraphs but drops far-away ordinary ones", () => {
    const filler = Array.from({ length: 6 }, (_, i) => `Remark number ${i} about nothing in particular.\n`).join("\n");
    const d = parseTex(text.replace("The next lemma is a simple warm-up.", filler + "\nThe next lemma is a simple warm-up."));
    const blocks = contextProse(d, d.byLabel.get("lem:warm")!);
    expect(blocks.some((b) => b.lines.join(" ").includes("we write"))).toBe(true);
    expect(blocks.some((b) => b.lines.join(" ").includes("Remark number 0"))).toBe(false);
    expect(blocks.some((b) => b.lines.join(" ").includes("Remark number 5"))).toBe(true);
  });

  it("stays within the size budget", () => {
    const big = Array.from({ length: 40 }, (_, i) => `We write $x_{${i}}$ for the ${i}th thing, ${"and so on ".repeat(30)}.\n`).join("\n");
    const d = parseTex(text.replace("\\section{Setting}", "\\section{Setting}\n\n" + big));
    const total = contextProse(d, d.byLabel.get("lem:warm")!).reduce((s, b) => s + b.lines.join("\n").length, 0);
    expect(total).toBeLessThanOrEqual(8000);
  });
});

function fake(doc: ReturnType<typeof parseTex>, id: string, verdict: Verdict): LeanifyResult {
  const e = doc.envs.find((x) => x.id === id)!;
  return {
    version: 2, texFile: "n.tex", env: { id, kind: e.kind, displayName: id, beginLine: e.beginLine, endLine: e.endLine, proofBeginLine: e.proof?.beginLine, proofEndLine: e.proof?.endLine },
    deps: [], verdict, claimedVerdict: verdict, summary: "", backTranslation: "", leanCode: "", leanStatement: "", leanDefinitions: "", contextUsed: [], axioms: [],
    issues: [], hypotheses: [], unusedHypotheses: [], suspectedUnused: [], strengthenings: [], leanVersion: "v", runner: "", seconds: 1, jobDir: "",
    timestamp: new Date().toISOString(), contextHash: contextHash(doc, e), meaningHash: meaningHash(doc, e), agent: "a",
  };
}

describe("notes and the cache", () => {
  const doc = parseTex(text);
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "leanify-notes-"));

  it("marks a verdict out of date when a note for it is added, and only that one", () => {
    const d = tmp();
    store(d, doc, doc.byLabel.get("lem:warm")!, fake(doc, "lem:warm", "refuted"));
    store(d, doc, doc.byLabel.get("lem:two")!, fake(doc, "lem:two", "certified"));
    const t2 = text.replace("\\begin{lemma}\\label{lem:warm}", "% leanify: \\mid is reversed here\n\\begin{lemma}\\label{lem:warm}");
    const d2 = parseTex(t2);
    const c = lookup(d, d2, d2.byLabel.get("lem:warm")!);
    expect(c.kind).toBe("stale");
    if (c.kind === "stale") expect(c.reasons.join()).toMatch(/your notes, the notation/);
    expect(lookup(d, d2, d2.byLabel.get("lem:two")!).kind).toBe("hit");
  });

  it("marks everything after it out of date when an in-line definition changes, but not for other prose", () => {
    const d = tmp();
    store(d, doc, doc.byLabel.get("lem:two")!, fake(doc, "lem:two", "certified"));
    const reworded = parseTex(text.replace("The next lemma is a simple warm-up.", "The next lemma is an easy warm-up."));
    expect(lookup(d, reworded, reworded.byLabel.get("lem:two")!).kind).toBe("hit");
    const redefined = parseTex(text.replace("if $b$ divides $a$", "if $a$ divides $b$"));
    expect(lookup(d, redefined, redefined.byLabel.get("lem:two")!).kind).toBe("stale");
  });

  it("treats results from Leanify 0.3 (which did not read the text or notes) as out of date", () => {
    const d = tmp();
    const { meaningHash: _, ...old } = fake(doc, "lem:two", "refuted");
    store(d, doc, doc.byLabel.get("lem:two")!, old as LeanifyResult);
    const c = lookup(d, doc, doc.byLabel.get("lem:two")!);
    expect(c.kind).toBe("stale");
    if (c.kind === "stale") expect(c.reasons.join()).toMatch(/older Leanify/);
  });

  it("is not affected by adding or removing a dispute", () => {
    const d = tmp();
    store(d, doc, doc.byLabel.get("lem:two")!, fake(doc, "lem:two", "refuted"));
    const d2 = parseTex(text.replace("\\begin{lemma}\\label{lem:two}", "% leanify-disputed: no\n\\begin{lemma}\\label{lem:two}"));
    expect(lookup(d, d2, d2.byLabel.get("lem:two")!).kind).toBe("hit");
  });
});

describe("disputed results in the blueprint", () => {
  it("shows a disputed verdict as disputed, never certified, and blocks full certification of what uses it", () => {
    const t = text.replace("For all $n$, $n^2 \\mid n$.", "For all $n$, $n^2 \\mid n$, by Lemma~\\ref{lem:two}.");
    const doc = parseTex(t);
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "leanify-notes-"));
    store(d, doc, doc.byLabel.get("lem:two")!, fake(doc, "lem:two", "refuted"));
    const thm = fake(doc, "thm:x", "certified");
    store(d, doc, doc.byLabel.get("thm:x")!, thm);
    let bp = buildBlueprint(doc, "n.tex", d);
    const st = (id: string) => bp.nodes.find((n) => n.id === id)!;
    expect(st("thm:x").status).toBe("disputed"); // even a certificate, if the author disputes it
    expect(st("thm:x").detail).toMatch(/reversed notation makes this true/);
    expect(st("lem:two").status).toBe("false");
    // a dispute on a refuted lemma does not make what relies on it fully certified
    const t2 = t.replace("\\begin{lemma}\\label{lem:two}", "% leanify-disputed: wrong reading\n\\begin{lemma}\\label{lem:two}")
      .replace("% leanify-disputed: the reversed notation makes this true\n", "");
    const doc2 = parseTex(t2);
    store(d, doc2, doc2.byLabel.get("thm:x")!, { ...fake(doc2, "thm:x", "certified"), deps: [{ id: "lem:two", axiom: "x", statementHash: "" }] });
    bp = buildBlueprint(doc2, "n.tex", d);
    expect(st("lem:two").status).toBe("disputed");
    expect(st("thm:x").status).not.toBe("fully_certified");
    expect(renderText(bp)).toMatch(/disputed/);
  });

  it("tracks endLine on multi-line disputes and marks stale session results", () => {
    const t = text.replace(
      "% leanify-disputed: the reversed notation makes this true",
      "% leanify-disputed: line one\n% leanify-disputed: line two",
    );
    const d = parseTex(t);
    const disp = d.byLabel.get("thm:x")!.disputed!;
    expect(disp.endLine).toBe(disp.line + 1);
    // Session result whose meaningHash no longer matches becomes stale
    const d2 = parseTex(text.replace("if $b$ divides $a$", "if $a$ divides $b$"));
    const staleRes = fake(parseTex(text), "lem:two", "unformalisable");
    const bp = buildBlueprint(d2, "n.tex", fs.mkdtempSync(path.join(os.tmpdir(), "leanify-sess-")), (e) => (e.id === "lem:two" ? staleRes : undefined));
    expect(bp.nodes.find((n) => n.id === "lem:two")!.status).toBe("stale");
  });

  it("escapes backslashes in DOT output and renders result HTML with nonce CSP and no inline onclick", () => {
    const t = '\\begin{theorem}[$\\ell^2$ "bound"]\nX.\n\\end{theorem}';
    const d = parseTex(t);
    const bp = buildBlueprint(d, "b.tex", fs.mkdtempSync(path.join(os.tmpdir(), "leanify-dot-")));
    expect(renderDot(bp)).toContain('\\"bound\\"');
    expect(renderDot(bp)).toContain("\\\\ell");

    const id = d.envs[0].id;
    const r: any = {
      ...fake(d, id, "step_failed"),
      hypotheses: [{ lean_name: "h", tex: "<img src=x onerror=alert(1)>", tex_line: "1});evil();//" }],
      firstProblem: { tex_line: 1, kind: "gap", explanation: "<b>bad</b>" },
    };
    const html = renderResultHtml(r, "X.", { cspSource: "vscode-webview://test", nonce: "abc123" });
    expect(html).toContain("script-src 'nonce-abc123'");
    expect(html).not.toContain("onclick=");
    expect(html).not.toContain("evil()");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});
