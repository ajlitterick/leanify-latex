// A folder (optionally zipped) for sharing a paper's Lean check with people who do not use Leanify:
// the blueprint, one Lean file per checked result with a plain-mathematics header, an index and a
// README. Built from the result cache; nothing is run unless `checkProject` asks to compile the files.

import * as fs from "fs";
import * as path from "path";
import { spawn, spawnSync } from "child_process";
import { Blueprint, BpNode, renderBlueprintHtml, renderDot, statusText } from "./blueprint";
import { LeanifyResult } from "./agent/types";

export interface ShareOptions {
  /** Replace `import FROM` by `import TO` (e.g. a library's development name by its published name). */
  renameImports?: [string, string][];
  /** A URL for the Lean library the proofs import, mentioned in the README. */
  libraryUrl?: string;
}

export interface ShareEntry {
  name: string; label?: string; line: number; status: string; verdict?: string;
  axioms?: string[]; uses: string[]; checked?: string; file?: string;
}

export interface ShareSummary { dir: string; entries: ShareEntry[]; leanFiles: string[]; graphPdf: boolean }

/** A comment body cannot contain the comment delimiters. */
const safeComment = (s: string) => s.replace(/-\//g, "- /").replace(/\/-/g, "/ -");

/** File name for a result: its label (characters outside [A-Za-z0-9_-] become _), else its line. */
export function shareFileName(n: BpNode, taken: Set<string>): string {
  const label = /\[([^\]]+)\]\s*$/.exec(n.name)?.[1];
  let base = (label ?? `line${n.line}`).replace(/[^A-Za-z0-9_-]/g, "_");
  if (taken.has(base)) base = `${base}_L${n.line}`;
  taken.add(base);
  return `${base}.lean`;
}

export function applyImportRenames(code: string, renames: [string, string][] = []): string {
  let out = code;
  for (const [from, to] of renames) {
    const esc = from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`^(import\\s+)${esc}(?=\\s|$)`, "gm"), `$1${to}`);
  }
  return out;
}

/** The Lean file for one result: a header in plain mathematics, then the code. */
export function shareLeanFile(n: BpNode, texFile: string, opts: ShareOptions = {}): string | undefined {
  const r = n.result;
  // An unformalisable result's code is at most a stand-in: nothing worth sharing.
  if (!r || !r.leanCode?.trim() || r.verdict === "unformalisable" || r.verdict === "rejected") return undefined;
  const uses = (r.deps ?? []).map((d) => d.texRef ?? d.id);
  const hyps = (r.hypotheses ?? []).map((h) => `  ${h.lean_name}: ${h.tex}`);
  const body = [
    `${n.name}, ${texFile} line ${n.line}`,
    `Status: ${statusText(n.status)}${n.detail && n.detail !== statusText(n.status) ? ` (${n.detail})` : ""}`,
    `Leanify verdict: ${r.verdict}`,
    `Axioms used: ${(r.axioms ?? []).join(", ") || "(not recorded)"}`,
    uses.length ? `Assumes these results from the paper (as Lean axioms): ${uses.join(", ")}` : `Assumes no other results from the paper.`,
    `Checked: ${r.timestamp}${r.leanVersion ? `  (${r.leanVersion.split("\n").join("; ")})` : ""}`,
    ``,
    `Summary: ${r.summary ?? ""}`,
    ...(r.backTranslation ? [``, `The Lean statement, read back into mathematics:`, r.backTranslation] : []),
    ...(r.formalisationNotes ? [``, `Formalisation notes:`, r.formalisationNotes] : []),
    ...(hyps.length ? [``, `Hypotheses, and the words of the paper they come from:`, ...hyps] : []),
  ].join("\n");
  let code = applyImportRenames(r.leanCode.trimEnd(), opts.renameImports);
  if (/\btheorem\s+leanify_main\b/.test(code) && !/#print\s+axioms\s+leanify_main\b/.test(code)) code += "\n\n#print axioms leanify_main";
  return `/-\n${safeComment(body)}\n-/\n\n${code}\n`;
}

function countsLine(bp: Blueprint): string {
  const results = bp.nodes.filter((n) => n.role === "result");
  const parts = (Object.keys(bp.counts) as (keyof Blueprint["counts"])[])
    .filter((s) => s !== "definition" && bp.counts[s])
    .map((s) => `${bp.counts[s]} ${statusText(s)}`);
  return `Of the ${results.length} results: ${parts.join(", ")}.`;
}

export function shareReadme(bp: Blueprint, entries: ShareEntry[], opts: ShareOptions & { graphPdf: boolean; date: string }): string {
  const files = entries.filter((e) => e.file).length;
  return `# Lean check of *${bp.file}*

Snapshot of ${opts.date}. This folder records a machine check of the paper's results in the Lean 4
proof assistant, made with Leanify: each result and its proof were translated into a Lean statement
and proof, and Lean checked them. Nothing here needs to be installed to read it.

## What is in this folder

- \`blueprint.html\` (open in any web browser; works offline): every result, its status, and arrows
  showing which results use which.${opts.graphPdf ? "\n- `blueprint-graph.pdf`: the dependency graph on one page." : ""}
- \`blueprint.dot\`: the same graph in Graphviz format.
- \`lean/\`: ${files} Lean file${files === 1 ? "" : "s"}, one per result that has Lean code, named after the result's \`\\label\`.
  Each starts with a comment giving, in plain mathematics:
  - the status and verdict, and the results from the paper it assumes;
  - the Lean statement read back into mathematics, so you can judge whether it says what the paper says;
  - formalisation notes: choices made in translating the statement, and anything the proof needed
    that the paper leaves implicit;
  - each hypothesis of the Lean statement, with the words in the paper it comes from.

  After the comment comes the Lean code, ending in \`#print axioms leanify_main\`.
- \`lean/index.json\`: the same information in machine-readable form.

## What the statuses mean

${countsLine(bp)}

- **Certified**: Lean accepts the statement and a complete proof, with no \`sorry\` (gaps) and using only
  Lean's standard axioms (\`propext\`, \`Classical.choice\`, \`Quot.sound\`). A certified result may
  *assume* other results of the paper; these appear as Lean \`axiom\`s in the namespace
  \`Leanify.Context\`, named after their labels, and are listed at the top of the file. **Fully
  certified** means the result and everything it assumes, all the way down, are certified.
- **Problem found**: the statement was formalised but not every step of the proof (the file shows
  where, with \`sorry\`), or only the statement was formalised.
- **Could not formalise**: the result needs material that is not available in Lean. No file is given.
- **Out of date**: the text has changed since the result was checked.

A certificate is only as good as the statement: please read the "read back into mathematics" part of
each file. That is where a mistranslation would show.

## Checking the proofs yourself (optional)

This needs Lean 4 and Mathlib${opts.libraryUrl ? `, and the Lean library the proofs import (${opts.libraryUrl})` : ""}.
Inside a Lake project that provides ${opts.libraryUrl ? "them" : "Mathlib and anything else the files import"}, run

\`\`\`
lake env lean path/to/lean/FILE.lean
\`\`\`

A file passes if Lean reports no errors and \`#print axioms leanify_main\` lists only \`propext\`,
\`Classical.choice\`, \`Quot.sound\` and the \`Leanify.Context\` axioms for the results it assumes.
`;
}

/** Write the share folder `dir` (created; must not exist or be empty). */
export function writeShare(bp: Blueprint, texFile: string, dir: string, opts: ShareOptions = {}): ShareSummary {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} exists and is not empty`);
  fs.mkdirSync(path.join(dir, "lean"), { recursive: true });
  fs.writeFileSync(path.join(dir, "blueprint.html"), renderBlueprintHtml(bp, { interactive: false }), "utf8");
  const dot = renderDot(bp);
  fs.writeFileSync(path.join(dir, "blueprint.dot"), dot, "utf8");
  // Graphviz, if installed, draws the whole graph on one page (the HTML's graph scrolls on screen).
  let graphPdf = false;
  try {
    const g = spawnSync("dot", ["-Tpdf", "-o", path.join(dir, "blueprint-graph.pdf")], { input: dot, timeout: 60_000 });
    graphPdf = g.status === 0 && fs.existsSync(path.join(dir, "blueprint-graph.pdf"));
  } catch { graphPdf = false; }
  if (!graphPdf) fs.rmSync(path.join(dir, "blueprint-graph.pdf"), { force: true });

  const taken = new Set<string>();
  const entries: ShareEntry[] = [];
  const leanFiles: string[] = [];
  const base = path.basename(texFile);
  for (const n of bp.nodes.filter((x) => x.role === "result").sort((a, b) => a.line - b.line)) {
    const r: LeanifyResult | undefined = n.result;
    const e: ShareEntry = {
      name: n.name, line: n.line, status: statusText(n.status), verdict: r?.verdict, axioms: r?.axioms,
      uses: (r?.deps ?? []).map((d) => d.texRef ?? d.id), checked: r?.timestamp,
    };
    const label = /\[([^\]]+)\]\s*$/.exec(n.name)?.[1];
    if (label) e.label = label;
    const text = shareLeanFile(n, base, opts);
    if (text) {
      e.file = shareFileName(n, taken);
      fs.writeFileSync(path.join(dir, "lean", e.file), text, "utf8");
      leanFiles.push(path.join(dir, "lean", e.file));
    }
    entries.push(e);
  }
  fs.writeFileSync(path.join(dir, "lean", "index.json"), JSON.stringify(entries, null, 1) + "\n", "utf8");
  const date = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(path.join(dir, "README.md"), shareReadme(bp, entries, { ...opts, graphPdf, date }), "utf8");
  return { dir, entries, leanFiles, graphPdf };
}

export interface CompileOutcome { file: string; ok: boolean; sorry: boolean; axioms?: string[]; log: string }

/** Compile each file with `lake env lean` inside `project`, `jobs` at a time. */
export async function compileShared(files: string[], project: string, jobs = 4, timeoutMs = 20 * 60_000): Promise<CompileOutcome[]> {
  const out: CompileOutcome[] = new Array(files.length);
  let next = 0;
  const one = (file: string) => new Promise<CompileOutcome>((resolve) => {
    const p = spawn("lake", ["env", "lean", path.resolve(file)], { cwd: project });
    let log = "";
    p.stdout.on("data", (d) => { log += d; });
    p.stderr.on("data", (d) => { log += d; });
    const timer = setTimeout(() => { p.kill("SIGTERM"); log += "\n(timed out)"; }, timeoutMs);
    const done = (code: number | null) => {
      clearTimeout(timer);
      const flat = log.replace(/\n\s*/g, " ");
      const ax = /'leanify_main' depends on axioms: \[([^\]]*)\]/.exec(flat)?.[1].split(",").map((s) => s.trim()).filter(Boolean);
      resolve({ file, ok: code === 0 && !/\berror:/.test(log), sorry: /declaration uses [`']sorry/.test(log) || (ax ?? []).includes("sorryAx"), axioms: ax, log });
    };
    p.on("close", done);
    p.on("error", (e) => { log += String(e); done(1); });
  });
  await Promise.all(Array.from({ length: Math.max(1, Math.min(jobs, files.length)) }, async () => {
    while (next < files.length) { const i = next++; out[i] = await one(files[i]); }
  }));
  return out;
}

/** Zip `dir` into `zipFile` with the system `zip` command (the zip holds the folder itself). */
export function zipFolder(dir: string, zipFile: string): void {
  const z = spawnSync("zip", ["-qr", path.resolve(zipFile), path.basename(dir)], { cwd: path.dirname(path.resolve(dir)) });
  if (z.error || z.status !== 0) throw new Error(`zip failed${z.error ? `: ${z.error.message}` : `: ${z.stderr}`} (is the zip command installed?)`);
}
