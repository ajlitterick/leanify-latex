// Reading declarations out of a submitted Lean file (no elaboration): the header of `leanify_main`
// and the top-level definitions its statement depends on. Used for display, for frozen statements
// and for comparing attempts.

import { declHeaderSpan, stripLeanComments } from "./verify";

/** `theorem leanify_main ... :=` (the declaration header), for display. */
export function extractDecl(code: string, name: string, keyword = "theorem"): string {
  const span = declHeaderSpan(code, name, keyword);
  if (span) return code.slice(span.declStart, span.end).trim();
  const clean = stripLeanComments(code);
  const m = new RegExp(`\\b${keyword}\\s+${name.replace(/[.']/g, (c) => "\\" + c)}(?![\\w'.])`).exec(clean);
  return m ? code.slice(m.index).trim().slice(0, 2000) : "";
}

/**
 * Top-level definitions in the Lean file (def/abbrev/structure/inductive/class/instance/notation),
 * one string per declaration. They are part of what the statement *means*.
 */
export function extractDefinitionChunks(code: string): string[] {
  const lines = code.split("\n");
  const clean = stripLeanComments(code).split("\n");
  const starts: number[] = [];
  clean.forEach((l, i) => { if (/^\S/.test(l)) starts.push(i); });
  const isDef = /^(@\[[^\]]*\]\s*)?((private|protected|noncomputable|scoped|local)\s+)*(def|abbrev|structure|inductive|class|instance|notation|infix[lr]?|prefix|postfix)\b/;
  const chunks: string[] = [];
  for (let k = 0; k < starts.length; k++) {
    const i = starts[k];
    if (!isDef.test(clean[i])) continue;
    let j = k + 1 < starts.length ? starts[k + 1] : lines.length;
    while (j > i + 1 && !clean[j - 1].trim()) j--;   // drop trailing blank and comment-only lines
    chunks.push(lines.slice(i, j).join("\n").trimEnd());
  }
  return chunks;
}

/** The definitions of `extractDefinitionChunks`, as one block of Lean. */
export const extractDefinitions = (code: string) => extractDefinitionChunks(code).join("\n\n");

/** Lean text without comments and with whitespace collapsed: for comparing declarations. */
export const normLean = (s: string) => stripLeanComments(s).replace(/\s+/g, " ").trim();

/** Occurrences of `sorry` outside comments and strings. */
export const countSorries = (code: string) => (stripLeanComments(code).match(/(?<![\w'.])sorry(?![\w'])/g) ?? []).length;
