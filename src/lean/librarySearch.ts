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

/**
 * Score an entry against the query words; 0 if some word matches nowhere. Every word must occur
 * (case-insensitively, as a substring) in the name, signature, docstring or module name. Matches in the
 * last component of the name count most, then the full name, then the signature, then the rest.
 */
export function scoreEntry(e: IndexEntry, words: string[]): number {
  const name = e.name.toLowerCase();
  const last = name.slice(name.lastIndexOf(".") + 1);
  const sig = e.signature.toLowerCase();
  const rest = `${(e.doc ?? "").toLowerCase()} ${e.module.toLowerCase()}`;
  let score = 0;
  for (const w of words) {
    if (last.includes(w)) score += 10;
    else if (name.includes(w)) score += 6;
    else if (sig.includes(w)) score += 3;
    else if (rest.includes(w)) score += 1;
    else return 0;
  }
  const q = words.join(" ");
  if (last === q || name === q) score += 25;
  if (e.kind !== "theorem" && e.kind !== "module") score += 1; // definitions first on ties: they say what a notion is called
  return score;
}

export interface SearchHit { entry: IndexEntry; score: number }

export function searchIndex(index: LibraryIndex, query: string, opts: { limit?: number; module?: string } = {}): { hits: SearchHit[]; total: number } {
  const words = queryWords(query);
  if (!words.length) return { hits: [], total: 0 };
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? DEFAULT_SEARCH_LIMIT)), MAX_SEARCH_LIMIT);
  const mod = opts.module?.trim();
  const all: SearchHit[] = [];
  for (const entry of index.entries) {
    if (mod && !(entry.module === mod || entry.module.startsWith(mod + "."))) continue;
    const score = scoreEntry(entry, words);
    if (score > 0) all.push({ entry, score });
  }
  all.sort((a, b) => b.score - a.score || a.entry.name.length - b.entry.name.length || a.entry.name.localeCompare(b.entry.name));
  return { hits: all.slice(0, limit), total: all.length };
}

const clipText = (s: string, n: number) => (s.length > n ? s.slice(0, n).trimEnd() + " …" : s);

/** The tool's answer: one block per hit, Lean-like, with the module and line. */
export function formatHits(query: string, r: { hits: SearchHit[]; total: number }): string {
  if (!r.hits.length) {
    return `No declaration of the library matches "${query}" (every word must occur in the name, signature, docstring or module). ` +
      `Try fewer or shorter words, a synonym, or part of a name (e.g. "centraliser" vs "centralizer", "Levi", "torus").`;
  }
  const blocks: string[] = [];
  let size = 0;
  for (const { entry: e } of r.hits) {
    const b = e.kind === "module"
      ? `module ${e.name}\n  ${clipText(e.doc ?? "", MAX_MODULE_DOC)}`
      : `${e.doc ? `/-- ${clipText(e.doc, MAX_DOC_SHOWN)} -/\n` : ""}${e.kind} ${e.name}${e.signature ? " " + e.signature : ""}\n  -- ${e.module}, line ${e.line}`;
    if (size + b.length > MAX_OUTPUT) break;
    blocks.push(b);
    size += b.length;
  }
  const more = r.total > blocks.length ? `\n\n(${r.total - blocks.length} more matches: add words or pass "module" to narrow the search.)` : "";
  return `${r.total} match${r.total === 1 ? "" : "es"} for "${query}"; showing ${blocks.length}. Signatures are from the source and omit ` +
    `section \`variable\`s: confirm with \`#check @Name\` before relying on one.\n\n${blocks.join("\n\n")}${more}`;
}
