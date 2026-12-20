// Result cache. A result is reused when nothing it actually depends on has changed:
//   - the key covers the result's own statement and proof text, the preamble macros and the
//     definitions available to it. Line numbers, the model and the prompts are NOT part of it:
//     inserting lines elsewhere must not invalidate anything, and a Lean certificate stays a
//     certificate whichever model found it;
//   - the earlier results the Lean proof actually relied on (recorded in `deps`) are checked
//     separately: if one of their statements changed, the cached result is reported as stale.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { TexDocument, TexEnv, shortHash } from "./tex/parse";
import { citedMaterial, contextAxioms, contextDefinitions, definitionalProse, notesFor } from "./agent/prompt";
import { LeanifyResult } from "./agent/types";
import { validateCachedResult } from "./util/validate";
import { countSorries, normLean } from "./lean/decls";

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

export function cacheKey(doc: TexDocument, target: TexEnv): string {
  const payload = {
    v: 2,
    macros: doc.macros.map(norm),
    target: { kind: target.kind, title: target.title ?? "", body: norm(target.body), proof: target.proof ? { title: target.proof.title ?? "", body: norm(target.proof.body) } : null },
    defs: contextDefinitions(doc, target).map((d) => norm(d.body)).sort(),
  };
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24);
}

export const statementHash = (e: TexEnv) => shortHash(e.body);

/** Which results were offered to the proof as citable context (ids and statements). */
export function contextHash(doc: TexDocument, target: TexEnv): string {
  return shortHash(contextAxioms(doc, target).map((a) => `${a.env.id}=${statementHash(a.env)}`).sort().join(";"));
}

/**
 * What the paper says the notation means, outside the statement itself: the author's notes for this
 * result and paragraphs before it that define something. When these change, every verdict (even a
 * certificate: it may now certify the wrong reading) is out of date.
 */
export function meaningHash(doc: TexDocument, target: TexEnv): string {
  const parts: unknown[] = [notesFor(doc, target).map((n) => norm(n.text)), definitionalProse(doc, target).map((b) => norm(b.lines.join(" ")))];
  // Cited tables/equations are part of the statement's meaning. Added only when present, so that the
  // hashes of results citing none are unchanged.
  const cited = citedMaterial(doc, target);
  if (cited.length) parts.push(cited.map((b) => norm(b.body)));
  return shortHash(JSON.stringify(parts));
}

/**
 * Results stored by earlier versions of Leanify were certified whenever leanify_main compiled without sorry,
 * even when the submission said the result could not be formalised (so leanify_main was a stand-in,
 * e.g. `True`). Such entries are read back as unformalisable.
 */
export function demoteStandIn(r: LeanifyResult): LeanifyResult {
  if (r.verdict !== "certified" || r.claimedVerdict !== "unformalisable") return r;
  return { ...r, verdict: "unformalisable", contextUsed: [], deps: [],
    issues: [...r.issues, "Lean proved leanify_main, but the submission said the result could not be formalised, so leanify_main is a stand-in and nothing is certified"] };
}

/** Certificates and counterexamples are facts checked by Lean; other verdicts depend on the model and its context. */
export const leanVerified = (r: LeanifyResult) => r.verdict === "certified" || r.verdict === "refuted";

export type CacheLookup =
  | { kind: "hit"; result: LeanifyResult }
  | { kind: "stale"; result: LeanifyResult; reasons: string[] }
  | { kind: "miss" };

export function cacheDirFor(workDir: string) { return path.join(workDir, ".leanify", "cache"); }

export function lookup(cacheDir: string, doc: TexDocument, target: TexEnv, opts: { leanVersion?: string } = {}): CacheLookup {
  const file = path.join(cacheDir, cacheKey(doc, target) + ".json");
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { kind: "miss" }; }
  const v = validateCachedResult(raw);
  if (!v) return { kind: "miss" };
  const r = demoteStandIn(v);
  const reasons: string[] = [];
  for (const d of r.deps ?? []) {
    const e = doc.envs.find((x) => x.id === d.id);
    if (!e) reasons.push(`${d.texRef ?? d.id} is no longer in the file (or its statement changed)`);
    else if (statementHash(e) !== d.statementHash) reasons.push(`the statement of ${d.texRef ?? d.id} changed`);
  }
  if (!leanVerified(r) && r.contextHash !== undefined && r.contextHash !== contextHash(doc, target))
    reasons.push("the earlier results available to the proof changed");
  if (r.meaningHash === undefined)
    reasons.push("it was checked by an older Leanify that did not read the paper's text or your notes");
  else if (r.meaningHash !== meaningHash(doc, target))
    reasons.push("your notes, the notation defined in the text, or a table or equation it cites changed");
  if (opts.leanVersion && r.leanVersion !== opts.leanVersion) reasons.push("the Lean/Mathlib version changed");
  const result = remap(r, target);
  return reasons.length ? { kind: "stale", result, reasons } : { kind: "hit", result };
}

/**
 * The most recent certificate for an earlier version of `target` (same id, i.e. same label), if any:
 * offered to the model as a head start when the result has to be checked again. Entries whose
 * statement and proof text are unchanged come first (only the context moved); otherwise the newest.
 */
export function previousCertificate(cacheDir: string, doc: TexDocument, target: TexEnv): LeanifyResult | undefined {
  let files: string[];
  try { files = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json")); } catch { return undefined; }
  let best: { r: LeanifyResult; score: string } | undefined;
  for (const f of files) {
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(path.join(cacheDir, f), "utf8")); } catch { continue; }
    const v = validateCachedResult(raw);
    if (!v || v.env.id !== target.id) continue;
    const r = demoteStandIn(v);
    if (r.verdict !== "certified" || !r.leanCode.trim()) continue;
    const sameText = f === cacheKey(doc, target) + ".json" ? "1" : "0";
    const score = sameText + r.timestamp;
    if (!best || score > best.score) best = { r, score };
  }
  return best?.r;
}

// Best partial attempt per result. A check that ends with `sorry` left is not offered as a head start
// by `previousCertificate`, and the cache entry for the current text is overwritten by the newest
// check, so a lucky run's progress used to be lost to a later, less lucky one. The best partial
// attempt (compiled, verified as step_failed or statement_only) is kept per result id and offered as
// a head start when there is no certificate to offer.

export const partialsDirFor = (cacheDir: string) => path.join(cacheDir, "partials");

const partialFile = (cacheDir: string, id: string) =>
  path.join(partialsDirFor(cacheDir), `${id.replace(/[^A-Za-z0-9_.-]/g, "_")}-${crypto.createHash("sha1").update(id).digest("hex").slice(0, 6)}.json`);

/** Is this result a partial attempt worth keeping (Lean accepted it, with `sorry` left)? */
export const isPartial = (r: LeanifyResult) =>
  (r.verdict === "step_failed" || r.verdict === "statement_only") && !!r.leanCode.trim() && r.leanCode.includes("leanify_main");

/**
 * Progress of a partial attempt, higher is better: a proof carried out step by step (`step_failed`)
 * beats a bare statement (`statement_only`); then fewer `sorry`s. Ties go to the newer attempt.
 * A crude measure (one large `sorry` counts as one), but it only ranks attempts at the same result.
 */
export function partialScore(r: LeanifyResult): number {
  return (r.verdict === "step_failed" ? 1000 : 0) - Math.min(countSorries(r.leanCode), 999);
}

export function readBestPartial(cacheDir: string, id: string): LeanifyResult | undefined {
  try {
    const v = validateCachedResult(JSON.parse(fs.readFileSync(partialFile(cacheDir, id), "utf8")));
    return v && v.env.id === id && isPartial(v) ? v : undefined;
  } catch { return undefined; }
}

/**
 * Keep `r` if it is a partial attempt at least as good as the stored one. With `frozenStatement`, an
 * attempt that does not use it is not kept, and a stored one that does not is replaced.
 * Returns whether `r` was stored.
 */
export function storeBestPartial(cacheDir: string, r: LeanifyResult, frozenStatement?: string): boolean {
  if (!isPartial(r)) return false;
  const uses = (x: LeanifyResult) => !frozenStatement || normLean(x.leanStatement) === normLean(frozenStatement);
  if (!uses(r)) return false;
  const old = readBestPartial(cacheDir, r.env.id);
  if (old && uses(old) && partialScore(old) > partialScore(r)) return false;
  const dest = partialFile(cacheDir, r.env.id);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(r, null, 2), "utf8");
  fs.renameSync(tmp, dest);
  return true;
}

export function store(cacheDir: string, doc: TexDocument, target: TexEnv, r: LeanifyResult) {
  fs.mkdirSync(cacheDir, { recursive: true });
  const dest = path.join(cacheDir, cacheKey(doc, target) + ".json");
  const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(r, null, 2), "utf8");
  fs.renameSync(tmp, dest);
}

/** Move line numbers stored in a cached result to where the statement and proof are now. */
export function remap(r: LeanifyResult, target: TexEnv): LeanifyResult {
  const old = r.env;
  const ds = target.beginLine - old.beginLine;
  const dp = target.proof && old.proofBeginLine !== undefined ? target.proof.beginLine - old.proofBeginLine : ds;
  const map = (l: number | undefined) => {
    if (l === undefined) return l;
    if (l >= old.beginLine && l <= old.endLine) return l + ds;
    if (old.proofBeginLine !== undefined && old.proofEndLine !== undefined && l >= old.proofBeginLine && l <= old.proofEndLine) return l + dp;
    return l;
  };
  return {
    ...r,
    env: { ...old, beginLine: target.beginLine, endLine: target.endLine, proofBeginLine: target.proof?.beginLine, proofEndLine: target.proof?.endLine },
    firstProblem: r.firstProblem ? { ...r.firstProblem, tex_line: map(r.firstProblem.tex_line)! } : undefined,
    hypotheses: r.hypotheses.map((h) => ({ ...h, tex_line: map(h.tex_line) })),
    authorNotes: r.authorNotes?.map((n) => ({ ...n, line: map(n.line) ?? n.line })),
  };
}
