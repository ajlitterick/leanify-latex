// Summarise a Lean library (the author's own definitions and theory, not in Mathlib) as Markdown, for
// `leanify.library.summaryFile`. The model cannot read files, so this summary is how it learns what
// the library offers; it can then read exact signatures itself with `#check` / `#print`.
//
// The parse is line-based and deliberately simple: declarations are recognised at column 0 (the usual
// Mathlib style), `namespace`/`section`/`end` are tracked to give fully qualified names, and proofs are
// dropped. It is a starting point the author can edit, not a faithful elaboration.

import * as fs from "fs";
import * as path from "path";
import { stripLeanComments } from "./verify";

export interface SummaryOptions {
  /** Include theorems and lemmas (default true). Without them only definitions, structures, classes, instances and notation are listed. */
  theorems?: boolean;
  /** Include docstrings (default true). */
  docs?: boolean;
  /** List theorems by name only, one line per module (their statements come from `#check`). */
  brief?: boolean;
  /** Only modules whose name is one of these or starts with one of them followed by `.` (default: all). */
  roots?: string[];
}

export interface ModuleSummary { module: string; doc?: string; lines: string[]; decls: number; theoremNames: string[] }

const MAX_MODULE_DOC = 1500;
const MAX_DEF_DOC = 500;
const MAX_THM_DOC = 250;
const MAX_HEADER = 500;
const MAX_FIELDS = 700;

const MODIFIERS = "(?:(?:private|protected|noncomputable|nonrec|scoped|local|partial|unsafe)\\s+)*";
const DECL = new RegExp(`^((?:@\\[[^\\]]*\\]\\s*)*)(${MODIFIERS})(def|abbrev|irreducible_def|structure|class\\s+inductive|class|inductive|theorem|lemma|instance)\\b(.*)$`, "s");
const NOTATION = new RegExp(`^(?:@\\[[^\\]]*\\]\\s*)*${MODIFIERS}(notation\\d*|infixl?|infixr|prefix|postfix)\\b`);

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n).trimEnd() + " …" : s);

/** Every `.lean` file under `dir` except build output, hidden folders and the lakefile, sorted. */
export function libraryFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".lean") && !(d === dir && e.name === "lakefile.lean")) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

export const moduleNameOf = (dir: string, file: string) =>
  path.relative(dir, file).replace(/\.lean$/, "").split(path.sep).join(".");

/** The first module docstring `/-! ... -/`, without its delimiters. */
function moduleDoc(raw: string): string | undefined {
  const m = /\/-!([\s\S]*?)-\//.exec(raw);
  return m ? m[1].trim() : undefined;
}

/** Text up to the first `:=`, `where` or `|` outside brackets (the declaration header), and the rest. */
function splitHeader(clean: string): { header: string; rest: string; stop: string } {
  let depth = 0;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if ("([{⦃⟨".includes(c)) depth++;
    else if (")]}⦄⟩".includes(c)) depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      if (c === ":" && clean[i + 1] === "=") return { header: clean.slice(0, i), rest: clean.slice(i + 2), stop: ":=" };
      if (c === "|" && /\s/.test(clean[i - 1] ?? " ")) return { header: clean.slice(0, i), rest: clean.slice(i), stop: "|" };
      if (/^where\b/.test(clean.slice(i, i + 6)) && /\s/.test(clean[i - 1] ?? " ")) return { header: clean.slice(0, i), rest: clean.slice(i + 5), stop: "where" };
    }
  }
  return { header: clean, rest: "", stop: "" };
}

/** The docstring among the raw lines just above a declaration (blank or attribute-only in `clean`). */
function docAbove(rawLines: string[], cleanLines: string[], start: number): string | undefined {
  let i = start - 1;
  while (i >= 0 && (!cleanLines[i].trim() || /^@\[[^\]]*\]\s*$/.test(cleanLines[i].trim()))) i--;
  const above = rawLines.slice(i + 1, start).join("\n");
  const all = [...above.matchAll(/\/--([\s\S]*?)-\//g)];
  return all.length ? collapse(all[all.length - 1][1]) : undefined;
}

/** One public declaration of a library module, for `library_search`. */
export interface LibraryDecl {
  module: string;
  kind: string;               // def, theorem (also for lemma), structure, class, instance, ...
  name: string;               // fully qualified, as far as the line-based parse can tell
  signature: string;          // the header after the name (binders and type), collapsed and clipped
  doc?: string;
  line: number;               // 1-based line in the source file
}

/**
 * The public declarations of one Lean source file, with fully qualified names, signatures and
 * docstrings. Same parse as `summariseModule` (column-0 declarations, `namespace`/`section`/`end`
 * tracking); anonymous instances and notation are skipped.
 */
export function moduleDeclarations(module: string, raw: string): LibraryDecl[] {
  const clean = stripLeanComments(raw);
  const rawLines = raw.split("\n");
  const cleanLines = clean.split("\n");
  const scopes: { ns: string[] }[] = [];
  const ns = () => scopes.flatMap((s) => s.ns);
  const out: LibraryDecl[] = [];
  const starts: number[] = [];
  cleanLines.forEach((l, i) => { if (/^\S/.test(l)) starts.push(i); });
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k];
    const e = k + 1 < starts.length ? starts[k + 1] : cleanLines.length;
    const text = cleanLines.slice(s, e).join("\n");
    const first = cleanLines[s].trim();
    const nsm = /^namespace\s+([\w.'«»]+)/.exec(first);
    if (nsm) { scopes.push({ ns: nsm[1].split(".") }); continue; }
    if (/^(noncomputable\s+)?section\b/.test(first)) { scopes.push({ ns: [] }); continue; }
    if (/^end\b/.test(first)) { scopes.pop(); continue; }
    const m = DECL.exec(text);
    if (!m) continue;
    const [, , mods, kwRaw, after] = m;
    if (/\bprivate\b/.test(mods)) continue;
    const kw = collapse(kwRaw);
    const h = collapse(splitHeader(after).header);
    const nm = /^([^\s:({[⦃]+)(.*)$/s.exec(h);
    if (!nm || (kw === "instance" && /^[:\[({]/.test(h))) continue;
    const name = nm[1].startsWith("_root_.") ? nm[1].slice(7) : [...ns(), nm[1]].join(".");
    out.push({
      module, kind: kw === "lemma" ? "theorem" : kw, name,
      signature: clip(nm[2].trim(), MAX_HEADER), doc: docAbove(rawLines, cleanLines, s), line: s + 1,
    });
  }
  return out;
}

/** The module docstring of a source file (for indexing), if any. */
export function moduleDocOf(raw: string): string | undefined {
  return moduleDoc(raw);
}

/** Summarise one Lean source file. */
export function summariseModule(module: string, raw: string, opts: SummaryOptions = {}): ModuleSummary {
  const withThms = opts.theorems !== false;
  const withDocs = opts.docs !== false;
  const clean = stripLeanComments(raw);
  const rawLines = raw.split("\n");
  const cleanLines = clean.split("\n");
  const scopes: { ns: string[] }[] = [];
  const ns = () => scopes.flatMap((s) => s.ns);
  const lines: string[] = [];
  const theoremNames: string[] = [];
  let decls = 0;

  // Column-0 lines start statements; each statement runs to the next one.
  const starts: number[] = [];
  cleanLines.forEach((l, i) => { if (/^\S/.test(l)) starts.push(i); });
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k];
    const e = k + 1 < starts.length ? starts[k + 1] : cleanLines.length;
    const text = cleanLines.slice(s, e).join("\n");
    const first = cleanLines[s].trim();

    const nsm = /^namespace\s+([\w.'«»]+)/.exec(first);
    if (nsm) { scopes.push({ ns: nsm[1].split(".") }); continue; }
    if (/^(noncomputable\s+)?section\b/.test(first)) { scopes.push({ ns: [] }); continue; }
    if (/^end\b/.test(first)) { scopes.pop(); continue; }
    if (/^(variable|open)\b/.test(first)) { lines.push(collapse(text)); continue; }
    if (/^@\[[^\]]*\]\s*$/.test(first)) continue; // an attribute line: the next statement is the declaration
    if (NOTATION.test(text)) {
      if (/^(?:@\[[^\]]*\]\s*)*[^\n]*\bprivate\b/.test(text)) continue;
      lines.push(clip(collapse(rawLines.slice(s, e).join(" ").replace(/\s--.*$/, "")), MAX_HEADER));
      continue;
    }
    const m = DECL.exec(text);
    if (!m) continue;
    const [, , mods, kwRaw, after] = m;
    if (/\bprivate\b/.test(mods)) continue;
    const kw = collapse(kwRaw);
    const isThm = kw === "theorem" || kw === "lemma";
    if (isThm && !withThms) continue;

    const { header, rest, stop } = splitHeader(after);
    let h = collapse(header);
    // Qualify the name (instances may be anonymous).
    const nm = /^([^\s:({[⦃]+)(.*)$/s.exec(h);
    if (nm && !(kw === "instance" && /^[:\[({]/.test(h))) {
      const name = nm[1].startsWith("_root_.") ? nm[1].slice(7) : [...ns(), nm[1]].join(".");
      h = name + nm[2];
    }
    if (isThm && opts.brief) {
      theoremNames.push(nm ? h.slice(0, h.length - nm[2].length) : h.split(/\s/)[0]);
      decls++;
      continue;
    }
    let line = `${kw === "lemma" ? "theorem" : kw} ${clip(h, MAX_HEADER)}`;
    if ((kw === "structure" || kw === "class") && stop === "where") {
      const fields = collapse(rest);
      if (fields) line += ` where ${clip(fields, MAX_FIELDS)}`;
    } else if (kw === "inductive" || kw === "class inductive") {
      const ctors = collapse(stop === "|" ? rest : "");
      if (ctors) line += ` ${clip("| " + ctors.replace(/^\|\s*/, ""), MAX_FIELDS)}`;
    }
    if (withDocs) {
      const d = docAbove(rawLines, cleanLines, s);
      if (d) lines.push(`/-- ${clip(d, isThm ? MAX_THM_DOC : MAX_DEF_DOC)} -/`);
    }
    lines.push(line);
    decls++;
  }
  return { module, doc: moduleDoc(raw), lines, decls, theoremNames };
}

/** Summarise every module of the library in `dir` as Markdown. */
export function summariseLibrary(dir: string, opts: SummaryOptions = {}): { markdown: string; modules: number; decls: number } {
  const roots = opts.roots ?? [];
  const mods: ModuleSummary[] = [];
  for (const f of libraryFiles(dir)) {
    const module = moduleNameOf(dir, f);
    if (roots.length && !roots.some((r) => module === r || module.startsWith(r + "."))) continue;
    const ms = summariseModule(module, fs.readFileSync(f, "utf8"), opts);
    if (ms.decls || ms.doc) mods.push(ms);
  }
  const decls = mods.reduce((n, m) => n + m.decls, 0);
  const parts = [
    `# Lean library: ${path.basename(path.resolve(dir))}`,
    `Generated by \`leanify library-summary\` from the library's source: ${mods.length} modules, ${decls} declarations` +
      `${opts.theorems === false ? " (definitions only)" : opts.brief ? " (theorems by name only)" : ""}. Names are fully qualified; \`variable\` lines give binders ` +
      `that the declarations after them take implicitly, and \`open\` lines show what the library's own files open (its ` +
      `notation and scoped instances may need the same \`open\`s). Proofs are omitted. Use \`#check @Name\` for exact signatures.`,
  ];
  for (const m of mods) {
    parts.push(`## \`${m.module}\``);
    if (m.doc && opts.docs !== false) parts.push(clip(m.doc, MAX_MODULE_DOC));
    if (m.lines.length) parts.push("```lean\n" + m.lines.join("\n") + "\n```");
    if (m.theoremNames.length) parts.push(`Theorems: ${m.theoremNames.map((n) => `\`${n}\``).join(", ")}`);
  }
  return { markdown: parts.join("\n\n") + "\n", modules: mods.length, decls };
}
