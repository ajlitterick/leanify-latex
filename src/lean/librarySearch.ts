// Search over the author's Lean library, for the `library_search` tool. The library summary sent with
// each check has to stay short (MAX_LIBRARY_SUMMARY), so for a large library it can only be a selection;
// this index covers every public declaration of the importable modules, and the model queries it.
//
// The index is built from the library's source with the same line-based parse as `library-summary`
// (no elaboration), so names and signatures are as written in the source: the model should confirm
// with `#check @Name` before relying on one.

import * as fs from "fs";
import { libraryFiles, moduleNameOf, moduleDeclarations, moduleDocOf, LibraryDecl } from "./librarySummary";

/** An index entry: a declaration, or a module (kind "module", with its docstring). */
export type IndexEntry = LibraryDecl;

export interface LibraryIndex { version: 1; entries: IndexEntry[] }

export const INDEX_FILE = "library-index.json";
export const DEFAULT_SEARCH_LIMIT = 15;
export const MAX_SEARCH_LIMIT = 40;
const MAX_OUTPUT = 12000;
const MAX_DOC_SHOWN = 300;
const MAX_MODULE_DOC = 600;

/** Is `module` one of `imports` or a submodule of one? (Empty `imports` = everything.) */
export const underImports = (module: string, imports: string[]) =>
  !imports.length || imports.some((r) => module === r || module.startsWith(r + "."));

/**
 * Index the modules under `dirs` that a submission may import (`imports` and their submodules).
 * Several folders may be given (e.g. a library and a dependency); a module found twice is indexed once.
 */
export function buildLibraryIndex(dirs: string[], imports: string[]): LibraryIndex {
  const entries: IndexEntry[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    for (const f of libraryFiles(dir)) {
      const module = moduleNameOf(dir, f);
      if (seen.has(module) || !underImports(module, imports)) continue;
      seen.add(module);
      const raw = fs.readFileSync(f, "utf8");
      const doc = moduleDocOf(raw);
      if (doc) entries.push({ module, kind: "module", name: module, signature: "", doc: doc.replace(/\s+/g, " ").trim(), line: 1 });
      entries.push(...moduleDeclarations(module, raw));
    }
  }
  return { version: 1, entries };
}

export function readLibraryIndex(file: string): LibraryIndex | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && v.version === 1 && Array.isArray(v.entries) ? (v as LibraryIndex) : undefined;
  } catch { return undefined; }
}

/** Lower-case words of a query; `.` and `_` inside a word are kept, so `Foo.bar_baz` stays one word. */
export const queryWords = (q: string) => q.toLowerCase().split(/[\s,;]+/).map((w) => w.trim()).filter(Boolean);

/** Words that say nothing about a declaration (dropped from a query unless nothing else is left). */
const STOP = new Set(["a", "an", "the", "of", "in", "is", "and", "or", "for", "to", "on", "with", "by", "if", "iff", "that", "its", "as", "at", "be", "are"]);

/** The words of a query that are searched for: filler words and one-character symbols dropped. */
export function searchWords(q: string): string[] {
  const all = queryWords(q);
  const kept = all.filter((w) => !STOP.has(w) && (w.length > 1 || /[a-z0-9]/.test(w)) && /[\p{L}\p{N}_]/u.test(w));
  return kept.length ? kept : all;
}

/**
 * Score an entry against the query words. A word counts if it occurs (case-insensitively, as a
 * substring) in the name, signature, docstring or module name; matches in the last component of the
 * name count most, then the full name, then the signature, then the rest. `missing` lists the words
 * that occur nowhere.
 */
export function matchEntry(e: IndexEntry, words: string[]): { score: number; matched: number; missing: string[] } {
  const name = e.name.toLowerCase();
  const last = name.slice(name.lastIndexOf(".") + 1);
  const sig = e.signature.toLowerCase();
  const rest = `${(e.doc ?? "").toLowerCase()} ${e.module.toLowerCase()}`;
  let score = 0;
  const missing: string[] = [];
  for (const w of words) {
    if (last.includes(w)) score += 10;
    else if (name.includes(w)) score += 6;
    else if (sig.includes(w)) score += 3;
    else if (rest.includes(w)) score += 1;
    else missing.push(w);
  }
  if (missing.length === words.length) return { score: 0, matched: 0, missing };
  const q = words.join(" ");
  if (last === q || name === q) score += 25;
  if (e.kind !== "theorem" && e.kind !== "module") score += 1; // definitions first on ties: they say what a notion is called
  return { score, matched: words.length - missing.length, missing };
}

/** Score when every word matches, else 0 (the old all-words rule). */
export function scoreEntry(e: IndexEntry, words: string[]): number {
  const m = matchEntry(e, words);
  return m.matched === words.length ? m.score : 0;
}

export interface SearchHit { entry: IndexEntry; score: number; matched: number; missing: string[] }

/** Fewest words a hit must match: all of one or two, at least half of more. */
export const minMatched = (n: number) => (n <= 2 ? Math.min(n, 1) : Math.ceil(n / 2));

/**
 * Entries matching most of the query, best first: by the number of words matched, then by score.
 * `total` counts every entry shown or not; `complete` those that match every word.
 */
export function searchIndex(index: LibraryIndex, query: string, opts: { limit?: number; module?: string } = {}): { hits: SearchHit[]; total: number; complete: number; words: string[] } {
  const words = searchWords(query);
  if (!words.length) return { hits: [], total: 0, complete: 0, words };
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? DEFAULT_SEARCH_LIMIT)), MAX_SEARCH_LIMIT);
  const mod = opts.module?.trim();
  const need = minMatched(words.length);
  const all: SearchHit[] = [];
  for (const entry of index.entries) {
    if (mod && !(entry.module === mod || entry.module.startsWith(mod + "."))) continue;
    const m = matchEntry(entry, words);
    if (m.matched >= need) all.push({ entry, ...m });
  }
  all.sort((a, b) => b.matched - a.matched || b.score - a.score || a.entry.name.length - b.entry.name.length || a.entry.name.localeCompare(b.entry.name));
  return { hits: all.slice(0, limit), total: all.length, complete: all.filter((h) => h.matched === words.length).length, words };
}

const clipText = (s: string, n: number) => (s.length > n ? s.slice(0, n).trimEnd() + " …" : s);

/** The tool's answer: one block per hit, Lean-like, with the module and line. */
export function formatHits(query: string, r: { hits: SearchHit[]; total: number; complete?: number; words?: string[] }): string {
  const words = r.words ?? searchWords(query);
  if (!r.hits.length) {
    return `No declaration of the library matches "${query}" (searched for: ${words.join(", ")}; a declaration must contain ` +
      `${words.length > 2 ? "at least half of these words" : "one of these words"} in its name, signature, docstring or module). ` +
      `Try shorter words, a synonym, or part of a name (e.g. "centraliser" vs "centralizer", "Levi", "torus", "Kill").`;
  }
  const blocks: string[] = [];
  let size = 0;
  for (const h of r.hits) {
    const e = h.entry;
    const miss = h.missing?.length ? `  [matches ${h.matched}/${words.length} words; not: ${h.missing.join(", ")}]` : "";
    const b = e.kind === "module"
      ? `module ${e.name}${miss}\n  ${clipText(e.doc ?? "", MAX_MODULE_DOC)}`
      : `${e.doc ? `/-- ${clipText(e.doc, MAX_DOC_SHOWN)} -/\n` : ""}${e.kind} ${e.name}${e.signature ? " " + e.signature : ""}\n  -- ${e.module}, line ${e.line}${miss}`;
    if (size + b.length > MAX_OUTPUT) break;
    blocks.push(b);
    size += b.length;
  }
  const complete = r.complete ?? r.total;
  const head = complete === r.total
    ? `${r.total} match${r.total === 1 ? "" : "es"} for "${query}"`
    : `${complete} declaration${complete === 1 ? "" : "s"} match every word of "${query}" and ${r.total - complete} more match some (marked)`;
  const more = r.total > blocks.length ? `\n\n(${r.total - blocks.length} more matches: add words or pass "module" to narrow the search.)` : "";
  return `${head}; showing ${blocks.length}. Signatures are from the source and omit ` +
    `section \`variable\`s: confirm with \`#check @Name\` before relying on one.\n\n${blocks.join("\n\n")}${more}`;
}
