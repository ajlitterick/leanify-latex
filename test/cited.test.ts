import { describe, it, expect, vi } from "vitest";
vi.mock("vscode", () => ({}));
import { parseTex } from "../src/tex/parse";
import { buildTask, citedMaterial } from "../src/agent/prompt";
import { meaningHash } from "../src/cache";

const tex = (rows: string) => [
  "\\documentclass{article}",
  "\\newtheorem{corollary}{Corollary}",
  "\\begin{document}",
  "\\begin{corollary}\\label{cor:t}",
  "  The subgroups are as in Table~\\ref{tab:x}, and $a = b$ by \\eqref{eq:ab}.",
  "\\end{corollary}",
  "{\\footnotesize",
  "\\begin{longtable}{c|c}",
  "  \\caption{Some rows.} \\label{tab:x} \\\\",
  rows,
  "\\end{longtable}",
  "}",
  "\\begin{equation} \\label{eq:ab} a = b \\end{equation}",
  "\\section{Later} \\label{sec:later}",
  "\\begin{corollary}\\label{cor:u} See Section~\\ref{sec:later}. \\end{corollary}",
  "\\end{document}",
].join("\n");

describe("tables and equations cited by a result", () => {
  it("records labelled non-theorem environments", () => {
    const doc = parseTex(tex("  $E_8$ & $D_7$ \\\\"));
    expect(doc.labelled.get("tab:x")).toMatchObject({ kind: "longtable", beginLine: 8, endLine: 11 });
    expect(doc.labelled.get("eq:ab")).toMatchObject({ kind: "equation", beginLine: 13, endLine: 13 });
    expect(doc.labelled.has("sec:later")).toBe(false);
    expect(doc.labelled.has("cor:t")).toBe(false);
  });

  it("sends the cited table with the statement", () => {
    const text = tex("  $E_8$ & $D_7$ \\\\");
    const doc = parseTex(text);
    const target = doc.byLabel.get("cor:t")!;
    expect(citedMaterial(doc, target).map((b) => b.label)).toEqual(["tab:x", "eq:ab"]);
    const task = buildTask({ texText: text, texFile: "a.tex", doc, target, axioms: [], leanVersion: "v" });
    expect(task).toContain("Tables, equations and figures");
    expect(task).toContain("L10:   $E_8$ & $D_7$");
    const other = doc.byLabel.get("cor:u")!;
    expect(buildTask({ texText: text, texFile: "a.tex", doc, target: other, axioms: [], leanVersion: "v" })).not.toContain("Tables, equations and figures");
  });

  it("tells the model the time limit of the run, and says nothing without one", () => {
    const text = tex("  $E_8$ & $D_7$ \\\\");
    const doc = parseTex(text);
    const target = doc.byLabel.get("cor:t")!;
    const base = { texText: text, texFile: "a.tex", doc, target, axioms: [], leanVersion: "v" };
    const t = buildTask({ ...base, timeLimitMinutes: 30 });
    expect(t).toContain("Time limit: 30 minutes");
    expect(t).toContain("submit by about minute 20");
    expect(buildTask({ ...base, timeLimitMinutes: 1 })).toContain("Time limit: 1 minute for");
    expect(buildTask(base)).not.toContain("Time limit");
  });

  it("marks the result out of date when the table changes, and only that result", () => {
    const d1 = parseTex(tex("  $E_8$ & $D_7$ \\\\"));
    const d2 = parseTex(tex("  $E_8$ & $E_7$ \\\\"));
    expect(meaningHash(d1, d1.byLabel.get("cor:t")!)).not.toBe(meaningHash(d2, d2.byLabel.get("cor:t")!));
    expect(meaningHash(d1, d1.byLabel.get("cor:u")!)).toBe(meaningHash(d2, d2.byLabel.get("cor:u")!));
  });
});

import { demoteStandIn } from "../src/cache";
describe("old cached stand-in certificates", () => {
  it("reads a certified result whose submission said unformalisable as unformalisable", () => {
    const base = { verdict: "certified", claimedVerdict: "unformalisable", issues: [], contextUsed: ["x"], deps: [{ id: "a" }] } as any;
    const d = demoteStandIn(base);
    expect(d.verdict).toBe("unformalisable");
    expect(d.deps).toEqual([]);
    expect(demoteStandIn({ ...base, claimedVerdict: "step_failed" }).verdict).toBe("certified");
  });
});

import { contextAxioms } from "../src/agent/prompt";
describe("the paragraph introducing a result stated without proof", () => {
  const src = [
    "\\documentclass{article}",
    "\\newtheorem{theorem}{Theorem}",
    "\\newtheorem{corollary}{Corollary}",
    "\\begin{document}",
    "\\begin{theorem}\\label{thm:big} Big. \\end{theorem}",
    "Theorem~\\ref{thm:big} allows an enumeration; the results are as follows.",
    "",
    "\\begin{corollary}\\label{cor:enum} The list. \\end{corollary}",
    "\\begin{corollary}\\label{cor:other} Other. \\end{corollary}",
    "\\begin{proof}[Proof of Theorem~\\ref{thm:big}] Long. \\end{proof}",
    "\\end{document}",
  ].join("\n");
  it("lets the result cite what that paragraph cites, even when its proof comes later", () => {
    const doc = parseTex(src);
    expect(contextAxioms(doc, doc.byLabel.get("cor:enum")!).map((a) => a.env.id)).toContain("thm:big");
    expect(contextAxioms(doc, doc.byLabel.get("cor:other")!).map((a) => a.env.id)).not.toContain("thm:big");
  });
});
