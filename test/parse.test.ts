import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { parseTex, envAtLine, stripComment, leanNameFromLabel, numbered } from "../src/tex/parse";
import { contextAxioms, buildTask } from "../src/agent/prompt";

const text = fs.readFileSync(path.join(__dirname, "fixtures", "sample.tex"), "utf8");
const lineOf = (needle: string) => text.split(/\r?\n/).findIndex((l) => l.includes(needle)) + 1;

describe("parseTex", () => {
  const doc = parseTex(text);

  it("finds theorem-like environments with labels, kinds and proofs", () => {
    const results = doc.envs.filter((e) => e.role === "result");
    expect(results.map((e) => e.label)).toEqual(["lem:odd-sum", "lem:consecutive", "prop:squares-mod-8", "claim:euler", "cor:sum-square"]);
    expect(results.every((e) => e.proof)).toBe(true);
    const prop = results[2];
    expect(prop.displayKind).toBe("Proposition");
    expect(prop.beginLine).toBe(lineOf("\\begin{proposition}"));
    expect(prop.proof!.beginLine).toBe(prop.endLine + 1);
    expect(prop.proof!.body).toContain("p \\equiv 1 \\pmod 4");
  });

  it("classifies definitions as context, not as results", () => {
    const defs = doc.envs.filter((e) => e.role === "definition");
    expect(defs).toHaveLength(1);
    expect(defs[0].label).toBe("def:odd-sum");
  });

  it("treats hypotheses, assumptions and conditions as context, by name or by heading", () => {
    const t = [
      "\\newtheorem{theorem}{Theorem}",
      "\\newtheorem{hypothesis}[theorem]{Hypothesis}",
      "\\newtheorem{ass}[theorem]{Assumption}",
      "\\newtheorem{cond}{Condition}",
      "\\newtheorem{sh}{Standing Hypotheses}",
      "\\newtheorem{hyplemma}{Lemma}",
      "\\begin{document}",
      "\\begin{hypothesis} \\label{np} We say $G$ \\emph{satisfies the normaliser property} if $H < N_P(H)$. \\end{hypothesis}",
      "\\begin{ass} \\label{a} $p$ is a prime. \\end{ass}",
      "\\begin{cond} \\label{c} $G$ is finite. \\end{cond}",
      "\\begin{sh} \\label{s} $k$ is algebraically closed. \\end{sh}",
      "\\begin{hyplemma} \\label{l} $1 = 1$. \\end{hyplemma}",
      "\\begin{theorem} \\label{t} Under Hypothesis~\\ref{np}, $2 = 2$. \\end{theorem}",
      "\\end{document}",
    ].join("\n");
    const d = parseTex(t);
    const role = (l: string) => d.envs.find((e) => e.label === l)?.role;
    expect(["np", "a", "c", "s"].map(role)).toEqual(["definition", "definition", "definition", "definition"]);
    expect(role("l")).toBe("result");
    expect(role("t")).toBe("result");
  });

  it("collects preamble macros", () => {
    expect(doc.macros).toContain("\\newcommand{\\N}{\\mathbb{N}}");
    expect(doc.macros.some((m) => m.includes("DeclareMathOperator"))).toBe(true);
  });

  it("locates the env from a cursor in the statement or in the proof", () => {
    expect(envAtLine(doc, lineOf("p^2 = 16k^2"))?.label).toBe("prop:squares-mod-8");
    expect(envAtLine(doc, lineOf("If $p$ is a prime"))?.label).toBe("prop:squares-mod-8");
    expect(envAtLine(doc, lineOf("\\begin{document}"))).toBeUndefined();
    expect(envAtLine(doc, lineOf("be the sum of the first"))).toBeUndefined(); // definitions are not checkable
  });

  it("handles comments, optional titles and nested environments", () => {
    const t = [
      "\\begin{theorem}[Main] % a comment with \\end{theorem}",
      "Text \\label{thm:x} with 50\\% and",
      "\\begin{enumerate}\\item a\\end{enumerate}",
      "\\end{theorem}",
    ].join("\n");
    const d = parseTex(t);
    expect(d.envs).toHaveLength(1);
    expect(d.envs[0]).toMatchObject({ title: "Main", label: "thm:x", beginLine: 1, endLine: 4 });
    expect(d.envs[0].body).toContain("enumerate");
    expect(stripComment("50\\% done % comment")).toBe("50\\% done ");
    expect(stripComment("x = 1 \\\\% \\end{theorem}")).toBe("x = 1 \\\\");
    expect(stripComment("x = 1 \\\\\\% not a comment")).toBe("x = 1 \\\\\\% not a comment");
  });

  it("ignores labels inside nested environments when finding the theorem label", () => {
    const t = [
      "\\begin{theorem}",
      "\\begin{equation}\\label{eq:inside} x = 1 \\end{equation}",
      "\\label{thm:outer}",
      "\\end{theorem}",
      "\\begin{lemma}",
      "\\begin{equation}\\label{eq:only} y = 2 \\end{equation}",
      "\\end{lemma}",
    ].join("\n");
    const d = parseTex(t);
    expect(d.envs[0].label).toBe("thm:outer");
    expect(d.envs[1].label).toBeUndefined();
  });

  it("supports custom theorem environments and starred variants", () => {
    const d = parseTex("\\newtheorem{conj}{Conjecture}\n\\begin{conj*}\nX\n\\end{conj*}\n\\begin{proof}Y\\end{proof}");
    expect(d.envs[0]).toMatchObject({ kind: "conj", displayKind: "Conjecture" });
    expect(d.envs[0].proof?.body).toBe("Y");
  });
});

describe("prompt building", () => {
  const doc = parseTex(text);
  const cor = doc.envs.find((e) => e.label === "cor:sum-square")!;

  it("offers earlier results as named context axioms", () => {
    const ax = contextAxioms(doc, cor);
    expect(ax.map((a) => a.name)).toEqual(["lem_odd_sum", "lem_consecutive", "prop_squares_mod_8", "claim_euler"]);
    expect(leanNameFromLabel(undefined, "lemma_L12")).toBe("lemma_L12");
    expect(leanNameFromLabel("1:weird", "x")).toBe("r_1_weird");
  });

  it("numbers the source lines as in the file", () => {
    const task = buildTask({ texText: text, texFile: "sample.tex", doc, target: cor, axioms: contextAxioms(doc, cor), leanVersion: "Lean 4" });
    expect(task).toContain(`L${cor.beginLine}: \\begin{corollary}`);
    expect(task).toContain("Leanify.Context.lem_odd_sum");
    expect(task).toContain("Definitions in the paper");
    expect(numbered("a\nb\nc", 2, 3)).toBe("L2: b\nL3: c");
  });
});
