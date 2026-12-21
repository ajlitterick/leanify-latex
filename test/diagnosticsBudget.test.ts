import { describe, it, expect } from "vitest";
import { formatDiagnosticsBudget, clipMessage, largeFileNote, LeanDiagnostic } from "../src/lean/diagnostics";

describe("largeFileNote", () => {
  it("is silent for a normal file and speaks for a very long one", () => {
    expect(largeFileNote("import Mathlib\n".repeat(400))).toBe("");
    const note = largeFileNote("lemma x : True := trivial\n".repeat(2443));
    expect(note).toContain("2443 lines");
    expect(note).toContain("cited_literature");
    expect(note.length).toBeLessThan(800);
  });
});

const goal = "p : N\n" + "h : some long hypothesis about a group and its subgroups\n".repeat(80) + "|- False";
const err = (line: number): LeanDiagnostic => ({ line, col: 2, severity: "error", message: `unsolved goals\n${goal}` });
const warn = (line: number): LeanDiagnostic => ({ line, col: 0, severity: "warning", message: "`SetLike.exists_of_lt` has been deprecated" });

describe("formatDiagnosticsBudget", () => {
  it("keeps a flood of long errors under the host's truncation threshold", () => {
    const ds = [...Array.from({ length: 56 }, (_, i) => err(10 + i)), ...Array.from({ length: 20 }, (_, i) => warn(200 + i))];
    const text = formatDiagnosticsBudget(ds);
    expect(text.length).toBeLessThanOrEqual(5000);
    expect(text).toMatch(/more not shown: .*errors/);
    expect(text).toContain("10:2: error");
  });

  it("lists errors before warnings when it has to drop something, but prints in source order", () => {
    const ds = [warn(1), ...Array.from({ length: 30 }, (_, i) => err(10 + i))];
    const text = formatDiagnosticsBudget(ds, { maxChars: 2500 });
    expect(text).not.toContain("1:0: warning");
    expect(text.indexOf("10:2: error")).toBeLessThan(text.indexOf("11:2: error"));
  });

  it("prints a short result in full, with no trailer", () => {
    const ds: LeanDiagnostic[] = [{ line: 3, col: 0, severity: "info", message: "'foo' depends on axioms: [propext]" }, warn(5)];
    expect(formatDiagnosticsBudget(ds)).toBe("3:0: info: 'foo' depends on axioms: [propext]\n5:0: warning: `SetLike.exists_of_lt` has been deprecated");
  });

  it("always shows the first diagnostic even when it alone exceeds the budget", () => {
    const text = formatDiagnosticsBudget([err(1)], { maxChars: 100, perMessage: 5000 });
    expect(text).toContain("1:2: error");
  });

  it("clipMessage cuts on a line boundary and says how much was left out", () => {
    const c = clipMessage(goal, 300);
    expect(c.length).toBeLessThan(400);
    expect(c).toMatch(/more characters of this message omitted/);
    expect(c.startsWith("unsolved") || c.startsWith("p : N")).toBe(true);
  });
});
