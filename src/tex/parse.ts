// Lightweight LaTeX scanning: theorem-like environments, proofs (including proofs given later in
// the paper), cross-references, macros, labels. Line numbers are 1-based, as in the editor.

import * as crypto from "crypto";

export interface TexProof {
  beginLine: number;
  endLine: number;
  body: string;
  title?: string;          // optional [Proof of Theorem~\ref{...}]
  deferred: boolean;       // other results come between the statement and this proof
  refs: string[];          // labels cited in the proof (\ref, \cref, \uses, ...), title excluded
}

export interface TexEnv {
  id: string;              // stable identifier: from the \label, else kind + hash of the statement
  kind: string;            // environment name, e.g. "lemma"
  role: "result" | "definition";
  displayKind: string;     // printed name from \newtheorem, e.g. "Lemma"
  title?: string;          // optional [Title]
  label?: string;          // \label{...} inside the statement
  beginLine: number;       // line of \begin{kind}
  endLine: number;         // line of \end{kind}
  body: string;            // statement text (between begin and end), comments stripped
  refs: string[];          // labels cited in the statement (incl. blueprint-style \uses{...})
  proof?: TexProof;
  notes: Note[];           // `% leanify: ...` comments that apply to this result
  disputed?: Note;         // `% leanify-disputed: ...`: the author disputes Leanify's verdict
}

/** An author's note to Leanify, written as a LaTeX comment. */
export interface Note { line: number; endLine?: number; text: string }

/** A paragraph of ordinary text (outside theorem-like environments and proofs), comments stripped. */
export interface ProseBlock {
  beginLine: number;
  endLine: number;
  lines: string[];
  definitional: boolean;   // looks like it introduces notation or a definition ("we write ...")
}

/** A proof environment whose result could not be determined. */
export interface OrphanProof { beginLine: number; endLine: number; title?: string; reason: string }

export interface TexDocument {
  macros: string[];        // \newcommand, \DeclareMathOperator, \def ... lines verbatim
  envs: TexEnv[];          // theorem-like environments in document order
  orphanProofs: OrphanProof[];
  theoremKinds: Map<string, string>;
  byLabel: Map<string, TexEnv>;
  prose: ProseBlock[];
  globalNotes: Note[];     // notes in the preamble, `% leanify(all): ...`, or above a definition
  labelled: Map<string, LabelledBlock>; // labels outside theorem-like environments and proofs (tables, figures, equations)
}

/** A labelled environment that is not a theorem-like environment or proof, e.g. a table or a displayed equation. */
export interface LabelledBlock { label: string; kind: string; beginLine: number; endLine: number; body: string }

/** Environments too large to send as a whole when a label inside them is cited. */
const MAX_LABELLED_LINES = 300;

/** `% leanify: text`, `% leanify(all): text`, `% leanify-disputed: text` (case-insensitive). */
const NOTE_RE = /^%+\s*leanify(-disputed|\s*\(\s*(?:all|global)\s*\))?\s*:\s*(.*)$/i;

/** Prose that introduces notation or a definition in passing. */
const DEFINITIONAL = new RegExp([
  String.raw`\b(?:we|I)\s+(?:will\s+)?(?:write|denote|define|call|say|use|set|put|let)\b`,
  String.raw`\bdenote[sd]?\b`, String.raw`\bis\s+(?:called|defined|said|denoted|written)\b`, String.raw`\bdefine[sd]?\b`,
  String.raw`\bstands?\s+for\b`, String.raw`\bnotation\b`, String.raw`\bmeans?\s+that\b`, String.raw`\bshorthand\b`,
  String.raw`\babbreviat`, String.raw`\bconvention\b`, String.raw`\\coloneqq`, String.raw`\\eqqcolon`, ":=",
  String.raw`\\(?:emph|textit|textbf|defn|define|defterm)\s*\{`,
].join("|"), "i");

const BUILTIN_KINDS: Record<string, string> = {
  theorem: "Theorem", lemma: "Lemma", proposition: "Proposition", corollary: "Corollary",
  claim: "Claim", conjecture: "Conjecture", fact: "Fact", observation: "Observation",
  thm: "Theorem", lem: "Lemma", prop: "Proposition", cor: "Corollary",
};

/** Count consecutive backslashes immediately before index `i`. */
function precedingBackslashes(s: string, i: number): number {
  let n = 0;
  for (let j = i - 1; j >= 0 && s[j] === "\\"; j--) n++;
  return n;
}

/** Remove a LaTeX comment from one line (a % preceded by an even number of backslashes). */
export function stripComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "%" && precedingBackslashes(line, i) % 2 === 0) return line.slice(0, i);
  }
  return line;
}

/** Brace balance of `s`, ignoring escaped `\{` and `\}` (preceded by an odd number of backslashes). */
function braceBalance(s: string): number {
  let d = 0;
  for (let i = 0; i < s.length; i++) {
    if ((s[i] === "{" || s[i] === "}") && precedingBackslashes(s, i) % 2 === 0) d += s[i] === "{" ? 1 : -1;
  }
  return d;
}

/** Find a top-level `\label{...}` in a theorem body, ignoring labels inside nested `\begin{...}...\end{...}` environments. */
function topLevelLabel(body: string): string | undefined {
  const re = /\\(begin|end)\s*\{([^}]+)\}|\\label\s*\{([^}]+)\}/g;
  let depth = 0;
  for (let m; (m = re.exec(body)); ) {
    if (m[1] === "begin") depth++;
    else if (m[1] === "end") depth = Math.max(0, depth - 1);
    else if (m[3] && depth === 0) return m[3].trim();
  }
  return undefined;
}

/** Labels cited in `text`: \ref, \eqref, \cref, \Cref, \autoref, \nameref, \vref, \uses (comma lists allowed). */
export function extractRefs(text: string): string[] {
  const out: string[] = [];
  const re = /\\(?:ref|eqref|cref|Cref|crefrange|autoref|Autoref|nameref|vref|Vref|cpageref|uses)\*?\s*\{([^}]*)\}/g;
  for (const m of text.matchAll(re)) for (const r of m[1].split(",")) { const t = r.trim(); if (t && !out.includes(t)) out.push(t); }
  return out;
}

export const shortHash = (s: string) => crypto.createHash("sha1").update(s.replace(/\s+/g, " ").trim()).digest("hex").slice(0, 8);

export function parseTex(text: string): TexDocument {
  const rawLines = text.split(/\r?\n/);
  const lines = rawLines.map(stripComment);
  const theoremKinds = new Map<string, string>(Object.entries(BUILTIN_KINDS));
  const macros: string[] = [];

  // Pass 1: \newtheorem and macro definitions (possibly spanning lines: collect until braces balance).
  const full = lines.join("\n");
  const ntRe = /\\newtheorem\*?\s*\{([^}]+)\}\s*(?:\[[^\]]*\])?\s*\{([^}]+)\}/g;
  for (let m; (m = ntRe.exec(full)); ) theoremKinds.set(m[1].trim(), m[2].trim());
  theoremKinds.delete("proof");
  for (const k of ["definition", "defn", "notation"]) if (!theoremKinds.has(k)) theoremKinds.set(k, k[0].toUpperCase() + k.slice(1));

  const macroStart = /\\(newcommand|renewcommand|providecommand|DeclareMathOperator|DeclarePairedDelimiter|def|let)\b/;
  for (let i = 0; i < lines.length; i++) {
    if (/\\begin\{document\}/.test(lines[i])) break;
    if (!macroStart.test(lines[i])) continue;
    let chunk = lines[i];
    let j = i;
    while (braceBalance(chunk) > 0 && j + 1 < lines.length && j - i < 20) chunk += "\n" + lines[++j];
    macros.push(chunk.trim());
    i = j;
  }

  // Pass 2: environments, with a stack so nested envs (e.g. enumerate inside lemma) are fine.
  // Proofs are collected separately and attributed afterwards.
  const envs: TexEnv[] = [];
  const proofs: { beginLine: number; endLine: number; title?: string; body: string }[] = [];
  const others: { kind: string; beginLine: number; endLine: number }[] = [];
  const beginEndRe = /\\(begin|end)\s*\{([^}]+)\}/g;
  const stack: { name: string; line: number; col: number }[] = [];
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    beginEndRe.lastIndex = 0;
    for (let m; (m = beginEndRe.exec(line)); ) {
      const [, which, nameRaw] = m;
      const name = nameRaw.trim();
      if (which === "begin") { stack.push({ name, line: li, col: m.index + m[0].length }); continue; }
      let k = stack.length - 1;
      while (k >= 0 && stack[k].name !== name) k--;
      if (k < 0) continue;
      const open = stack[k];
      stack.length = k;
      let body = sliceBetween(lines, open.line, open.col, li, m.index);
      const base = name.replace(/\*$/, "");
      let title: string | undefined;
      const tm = /^\s*\[((?:[^\[\]]|\[[^\]]*\])*)\]/.exec(body); // allow one level of [] inside
      if ((theoremKinds.has(base) || base === "proof") && tm) { title = tm[1].trim(); body = body.slice(tm[0].length); }
      if (theoremKinds.has(base)) {
        const b = body.trim();
        const label = topLevelLabel(b);
        envs.push({
          id: "", kind: base, role: isDefinitionKind(base, theoremKinds.get(base)!) ? "definition" : "result",
          displayKind: theoremKinds.get(base)!, title, label,
          beginLine: open.line + 1, endLine: li + 1, body: b,
          refs: extractRefs(b).filter((r) => r !== label), notes: [],
        });
      } else if (base === "proof") {
        proofs.push({ beginLine: open.line + 1, endLine: li + 1, title, body: body.trim() });
      } else if (base !== "document") {
        others.push({ kind: name, beginLine: open.line + 1, endLine: li + 1 });
      }
    }
  }
  envs.sort((a, b) => a.beginLine - b.beginLine);

  // Stable ids: the label when there is one, else kind + hash of the statement (so inserting lines
  // above a result does not change its identity).
  const byLabel = new Map<string, TexEnv>();
  const usedIds = new Set<string>();
  for (const e of envs) {
    const base = e.label ?? `${e.kind}_${shortHash(e.body)}`;
    let id = base;
    for (let n = 2; usedIds.has(id); n++) id = `${base}_${n}`;
    usedIds.add(id);
    e.id = id;
    if (e.label) byLabel.set(e.label, e);
  }

  const orphanProofs = attributeProofs(envs, proofs, byLabel);

  // Where the document body starts / ends (a file without \begin{document} is all body).
  const bodyStart = lines.findIndex((l) => /\\begin\s*\{document\}/.test(l)) + 1; // 1-based line, 0 if none
  const endIdx = lines.findIndex((l) => /\\end\s*\{document\}/.test(l));
  const bodyEnd = endIdx >= 0 ? endIdx + 1 : lines.length + 1;

  const globalNotes = attributeNotes(rawLines, envs, bodyStart);
  const prose = proseBlocks(lines, envs, proofs, bodyStart, bodyEnd);
  const labelled = labelledBlocks(lines, envs, proofs, others, byLabel);
  return { macros, envs, orphanProofs, theoremKinds, byLabel, prose, globalNotes, labelled };
}

/**
 * Collect `% leanify:` notes. Consecutive note lines of the same kind form one note. A note belongs
 * to the result whose statement or proof contains it, else to the next environment after it; notes
 * in the preamble, marked `(all)`, or attached to a definition apply to the whole paper.
 */
function attributeNotes(rawLines: string[], envs: TexEnv[], bodyStart: number): Note[] {
  const notes: { line: number; text: string; kind: "note" | "all" | "disputed" }[] = [];
  rawLines.forEach((raw, i) => {
    const comment = raw.slice(stripComment(raw).length).trim();
    const m = NOTE_RE.exec(comment);
    if (!m) return;
    const kind = !m[1] ? "note" : /disputed/i.test(m[1]) ? "disputed" : "all";
    const prev = notes[notes.length - 1];
    if (prev && prev.kind === kind && prev.line + countLines(prev.text) === i + 1 && stripComment(raw).trim() === "")
      prev.text += "\n" + m[2].trim();
    else notes.push({ line: i + 1, text: m[2].trim(), kind });
  });
  const results = envs.filter((e) => e.role === "result");
  const global: Note[] = [];
  for (const n of notes) {
    const endLine = n.line + countLines(n.text) - 1;
    const note: Note = { line: n.line, ...(endLine > n.line ? { endLine } : {}), text: n.text.replace(/\n/g, " ").trim() };
    const inside = envs.find((e) => n.line >= e.beginLine && n.line <= e.endLine)
      ?? results.find((e) => e.proof && n.line >= e.proof.beginLine && n.line <= e.proof.endLine);
    const target = inside ?? envs.find((e) => e.beginLine > n.line);
    if (n.kind === "disputed") { if (target && target.role === "result") target.disputed = note; continue; }
    if (n.kind === "all" || (bodyStart && n.line < bodyStart) || !target || target.role === "definition") global.push(note);
    else target.notes.push(note);
  }
  return global;
}

const countLines = (s: string) => s.split("\n").length;

/**
 * Labels outside theorem-like environments and proofs, each with the innermost environment around it
 * (a table, figure, equation, ...), so that a result citing "Table~\ref{tab:x}" can be sent the table.
 * Labels with no enclosing environment (sections) or in a very large one are skipped.
 */
function labelledBlocks(
  lines: string[], envs: TexEnv[], proofs: { beginLine: number; endLine: number }[],
  others: { kind: string; beginLine: number; endLine: number }[], byLabel: Map<string, TexEnv>,
): Map<string, LabelledBlock> {
  const res = new Map<string, LabelledBlock>();
  const inside = (l: number, s: { beginLine: number; endLine: number }) => l >= s.beginLine && l <= s.endLine;
  const labelRe = /\\label\s*\{([^}]+)\}/g;
  for (let li = 0; li < lines.length; li++) {
    const l = li + 1;
    for (const m of lines[li].matchAll(labelRe)) {
      const label = m[1].trim();
      if (!label || byLabel.has(label) || res.has(label)) continue;
      if (envs.some((e) => inside(l, e)) || proofs.some((p) => inside(l, p))) continue;
      const around = others.filter((o) => inside(l, o)).sort((a, b) => (a.endLine - a.beginLine) - (b.endLine - b.beginLine))[0];
      if (!around || around.endLine - around.beginLine + 1 > MAX_LABELLED_LINES) continue;
      res.set(label, { label, kind: around.kind, beginLine: around.beginLine, endLine: around.endLine,
        body: lines.slice(around.beginLine - 1, around.endLine).join("\n") });
    }
  }
  return res;
}

/** Paragraphs of the body outside theorem-like environments and proofs. */
function proseBlocks(
  lines: string[], envs: TexEnv[], proofs: { beginLine: number; endLine: number }[], bodyStart: number, bodyEnd: number,
): ProseBlock[] {
  const covered = new Uint8Array(lines.length + 2);
  for (const s of [...envs, ...proofs]) for (let l = s.beginLine; l <= s.endLine; l++) covered[l] = 1;
  const blocks: ProseBlock[] = [];
  let cur: { beginLine: number; lines: string[] } | undefined;
  const flush = (endLine: number) => {
    if (cur && cur.lines.join("").trim()) {
      const text = cur.lines.join("\n");
      if (!/^\s*(\\(maketitle|tableofcontents|newpage|clearpage|bigskip|medskip|noindent|appendix)\s*)+$/.test(text))
        blocks.push({ beginLine: cur.beginLine, endLine, lines: cur.lines, definitional: DEFINITIONAL.test(text) });
    }
    cur = undefined;
  };
  for (let l = Math.max(bodyStart + 1, 1); l < bodyEnd && l <= lines.length; l++) {
    const t = lines[l - 1];
    if (covered[l] || !t.trim()) { flush(l - 1); continue; }
    if (!cur) cur = { beginLine: l, lines: [] };
    cur.lines.push(t);
  }
  flush(Math.min(bodyEnd - 1, lines.length));
  // a paragraph that grows past the end of a block keeps its real end line
  for (const b of blocks) b.endLine = b.beginLine + b.lines.length - 1;
  return blocks;
}

/**
 * Decide which result each proof belongs to.
 *  1. A title that cites a label ("Proof of Theorem~\ref{thm:main}") wins.
 *  2. A title that names something else in words ("Proof of the Main Theorem", "Proof of Theorem 1")
 *     is matched against result titles; if it names a different kind of result than the one just
 *     before, the proof is left unattributed rather than guessed.
 *  3. Otherwise the proof belongs to the closest preceding result, if that result has no proof yet.
 */
function attributeProofs(
  envs: TexEnv[], proofs: { beginLine: number; endLine: number; title?: string; body: string }[], byLabel: Map<string, TexEnv>,
): OrphanProof[] {
  const results = envs.filter((e) => e.role === "result");
  const orphans: OrphanProof[] = [];
  const attach = (e: TexEnv, p: (typeof proofs)[number]) => {
    const between = results.some((r) => r !== e && r.beginLine > e.endLine && r.endLine < p.beginLine);
    e.proof = { beginLine: p.beginLine, endLine: p.endLine, body: p.body, title: p.title, deferred: between, refs: extractRefs(p.body).filter((r) => r !== e.label) };
  };
  for (const p of proofs) {
    const titleRefs = p.title ? extractRefs(p.title) : [];
    const named = titleRefs.map((r) => byLabel.get(r)).filter((e): e is TexEnv => !!e && e.role === "result");
    if (titleRefs.length) {
      const target = named.find((e) => !e.proof);
      if (target) attach(target, p);
      else orphans.push({ ...p, reason: named.length ? `${titleRefs.join(", ")} already has a proof` : `no result labelled ${titleRefs.join(", ")} in this file` });
      continue;
    }
    const prev = [...results].reverse().find((r) => r.endLine < p.beginLine);
    const ofWhat = p.title ? /^\s*proof\s+of\s+(?:the\s+)?(.+?)\s*\.?\s*$/i.exec(p.title)?.[1] : undefined;
    if (ofWhat) {
      // "Proof of the Main Theorem": match a result whose [title] appears in it.
      const byTitle = results.filter((r) => r.title && !r.proof && r.beginLine < p.beginLine && ofWhat.toLowerCase().includes(r.title.toLowerCase()));
      if (byTitle.length === 1) { attach(byTitle[0], p); continue; }
      const kindWord = /^([A-Za-z]+)/.exec(ofWhat)?.[1]?.toLowerCase();
      if (prev && kindWord && kindWord !== prev.displayKind.toLowerCase() && !(prev.title && ofWhat.toLowerCase().includes(prev.title.toLowerCase()))) {
        orphans.push({ ...p, reason: `"${p.title}" does not obviously refer to the ${prev.displayKind.toLowerCase()} just before it; write [Proof of ...~\\ref{label}]` });
        continue;
      }
    }
    if (prev && !prev.proof) attach(prev, p);
    else orphans.push({ ...p, reason: prev ? `the ${prev.displayKind.toLowerCase()} just before it already has a proof; write [Proof of ...~\\ref{label}]` : "no result before it" });
  }
  return orphans;
}

/**
 * Environments that are context, never something to prove. Besides definitions and notation this
 * includes hypotheses, assumptions and conditions: each either names a property ("we say G satisfies
 * the normaliser property if ...") or states a standing assumption ("p is a prime throughout").
 */
const DEFINITION_KINDS = /^(def|defn|definition|notation|setup|setting|convention|standing|hyp|hypothesis|hypotheses|assumption|assumptions|condition|conditions)$/i;
const DEFINITION_DISPLAYS = /^(definitions?|notations?|conventions?|settings?|hypothes[ie]s|assumptions?|conditions?|standing (?:hypothes[ie]s|assumptions?))$/i;

function isDefinitionKind(kind: string, display: string): boolean {
  return DEFINITION_KINDS.test(kind) || DEFINITION_DISPLAYS.test(display.trim());
}

function sliceBetween(lines: string[], l0: number, c0: number, l1: number, c1: number): string {
  if (l0 === l1) return lines[l0].slice(c0, c1);
  const parts = [lines[l0].slice(c0)];
  for (let i = l0 + 1; i < l1; i++) parts.push(lines[i]);
  parts.push(lines[l1].slice(0, c1));
  return parts.join("\n");
}

/** The result whose statement or proof contains `line` (1-based). */
export function envAtLine(doc: TexDocument, line: number): TexEnv | undefined {
  const results = doc.envs.filter((e) => e.role === "result");
  for (const e of results) if (line >= e.beginLine && line <= e.endLine) return e;
  for (const e of results) if (e.proof && line >= e.proof.beginLine && line <= e.proof.endLine) return e;
  // blank lines between a statement and a proof that follows it directly
  for (const e of results) if (e.proof && !e.proof.deferred && line > e.endLine && line < e.proof.beginLine) return e;
  return undefined;
}

/** Render a block of the original source with line numbers, for the model. */
export function numbered(text: string, fromLine: number, toLine: number): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (let i = fromLine; i <= toLine && i <= lines.length; i++) out.push(`L${i}: ${lines[i - 1]}`);
  return out.join("\n");
}

/** A Lean-identifier-safe name from an id like "lem:foo-bar" -> "lem_foo_bar". */
export function leanNameFromLabel(label: string | undefined, fallback: string): string {
  const base = (label ?? fallback).replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  return /^[A-Za-z]/.test(base) ? base : "r_" + base;
}

/** Human-readable reference, e.g. "Lemma (Foo) [lem:foo]". */
export function envDisplayName(e: TexEnv): string {
  let s = e.displayKind;
  if (e.title) s += ` (${e.title})`;
  if (e.label) s += ` [${e.label}]`;
  else s += ` at line ${e.beginLine}`;
  return s;
}
