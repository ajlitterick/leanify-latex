// The full "check in Lean" pipeline, independent of VS Code (used by the extension and the CLI).

import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LeanifyConfig, Secrets, describeAgent } from "./config";
import { parseTex, envAtLine, envDisplayName, TexDocument, TexEnv } from "./tex/parse";
import { makeRunner, LeanRunner } from "./lean/runner";
import { declHeaderSpan, probeUnused, mainBinderNames, stripLeanComments, MAIN, Verdict } from "./lean/verify";
import { buildTask, buildExploreTask, contextAxioms, notesFor, LibraryContext, MAX_HEAD_START } from "./agent/prompt";
import { AgentRun, runBackend } from "./agent/backends";
import { JobFile, LeanifyResult, Submission, Strengthening } from "./agent/types";
import { cacheDirFor, contextHash, meaningHash, leanVerified, lookup, previousCertificate, statementHash, store } from "./cache";
import { validateExploreDisk, validateSubmission, validateVerification } from "./util/validate";
import { AuthError, CancelledError } from "./util/errors";
import { buildLibraryIndex, INDEX_FILE, LibraryIndex } from "./lean/librarySearch";

export interface PipelineOptions {
  texText: string;
  texFile: string;             // path for display / result
  line: number;                // 1-based cursor line
  doc?: TexDocument;           // optional pre-parsed document (avoids re-parsing)
  target?: TexEnv;             // optional pre-resolved target environment
  config: LeanifyConfig;
  secrets: Secrets;            // API keys: never written to disk
  workDir: string;             // .leanify/ lives here (jobs, cache)
  extensionRoot: string;       // contains prompts/ and dist/mcpServer.js
  nodeExecutable: string;
  log: (s: string) => void;
  signal?: AbortSignal;
  useCache?: boolean;
  headStart?: boolean;         // offer the last certificate of an earlier version as a starting point (default true)
}

const versionCache = new Map<string, string>();

export async function leanVersion(runner: LeanRunner, key: string, signal?: AbortSignal): Promise<string> {
  const hit = versionCache.get(key);
  if (hit) return hit;
  const v = await runner.versionInfo(signal);
  versionCache.set(key, v);
  return v;
}

export function findTarget(texText: string, line: number): TexEnv | undefined {
  return envAtLine(parseTex(texText), line);
}

/** `theorem leanify_main ... :=` (the declaration header), for display. */
export function extractDecl(code: string, name: string, keyword = "theorem"): string {
  const span = declHeaderSpan(code, name, keyword);
  if (span) return code.slice(span.declStart, span.end).trim();
  const clean = stripLeanComments(code);
  const m = new RegExp(`\\b${keyword}\\s+${name.replace(/[.']/g, (c) => "\\" + c)}(?![\\w'.])`).exec(clean);
  return m ? code.slice(m.index).trim().slice(0, 2000) : "";
}

/**
 * Top-level definitions in the Lean file (def/abbrev/structure/inductive/class/instance/notation).
 * They are part of what the statement *means*, so they are shown next to it.
 */
export function extractDefinitions(code: string): string {
  const lines = code.split("\n");
  const clean = stripLeanComments(code).split("\n");
  const starts: number[] = [];
  clean.forEach((l, i) => { if (/^\S/.test(l)) starts.push(i); });
  const isDef = /^(@\[[^\]]*\]\s*)?((private|protected|noncomputable|scoped|local)\s+)*(def|abbrev|structure|inductive|class|instance|notation|infix[lr]?|prefix|postfix)\b/;
  const chunks: string[] = [];
  for (let k = 0; k < starts.length; k++) {
    const i = starts[k];
    if (!isDef.test(clean[i])) continue;
    const j = k + 1 < starts.length ? starts[k + 1] : lines.length;
    chunks.push(lines.slice(i, j).join("\n").trimEnd());
  }
  return chunks.join("\n\n");
}

/** Characters of the library summary sent with each check (about 30k tokens). */
export const MAX_LIBRARY_SUMMARY = 120_000;

/** Where `leanify.library.summaryFile` points: `~` expanded, relative paths from the .tex file's folder. */
export function resolveSummaryPath(file: string, baseDir: string): string {
  const f = file.startsWith("~/") || file === "~" ? path.join(os.homedir(), file.slice(1)) : file;
  return path.resolve(baseDir, f);
}

/** The author's library as offered to the model, or undefined if none is configured. */
export function loadLibrary(cfg: LeanifyConfig, baseDir: string, log: (s: string) => void = () => {}): LibraryContext | undefined {
  const { imports, summaryFile, sourceDirs } = cfg.library;
  if (!imports.length) {
    if (summaryFile || sourceDirs.length) log("leanify.library.summaryFile or sourceDirs is set but leanify.library.imports is empty: the library is not used.");
    return undefined;
  }
  const index = loadLibraryIndex(sourceDirs, imports, baseDir, log);
  if (!summaryFile) return { imports, index };
  const p = resolveSummaryPath(summaryFile, baseDir);
  let text: string;
  try { text = fs.readFileSync(p, "utf8"); } catch (e: any) {
    throw new Error(`Cannot read leanify.library.summaryFile (${p}): ${e?.message ?? e}`);
  }
  if (text.length > MAX_LIBRARY_SUMMARY) {
    log(`The library summary ${p} has ${text.length} characters; only the first ${MAX_LIBRARY_SUMMARY} are sent.`);
    text = text.slice(0, MAX_LIBRARY_SUMMARY) + "\n[... summary truncated: use #check / #print for the rest]";
  }
  return { imports, summary: text.trim(), index };
}

/**
 * Index the library sources in `sourceDirs` (paths resolved like the summary file) for the
 * `library_search` tool; undefined when none are configured or nothing importable is found.
 */
export function loadLibraryIndex(sourceDirs: string[], imports: string[], baseDir: string, log: (s: string) => void = () => {}): LibraryIndex | undefined {
  if (!sourceDirs.length) return undefined;
  const dirs = sourceDirs.map((d) => resolveSummaryPath(d, baseDir));
  for (const d of dirs) {
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) throw new Error(`leanify.library.sourceDirs: not a folder: ${d}`);
  }
  const index = buildLibraryIndex(dirs, imports);
  const decls = index.entries.filter((e) => e.kind !== "module").length;
  if (!decls) {
    log(`leanify.library.sourceDirs: no declarations found in modules under ${imports.join(", ")} (checked ${dirs.join(", ")}); library_search is off.`);
    return undefined;
  }
  return index;
}

/** Put the library index in a job directory; returns whether the job gets the library_search tool. */
function writeIndex(jobDir: string, library?: LibraryContext): boolean {
  if (!library?.index) return false;
  fs.writeFileSync(path.join(jobDir, INDEX_FILE), JSON.stringify(library.index), "utf8");
  return true;
}

const sameImports = (a: string[] | undefined, b: string[]) => JSON.stringify([...(a ?? [])].sort()) === JSON.stringify([...b].sort());

function newJobId(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `J${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}_${crypto.randomBytes(2).toString("hex")}`;
}

function readJsonValidated<T>(p: string, validate: (v: unknown) => T | undefined): T | undefined {
  try { return validate(JSON.parse(fs.readFileSync(p, "utf8"))); } catch { return undefined; }
}

function mergeUsage(result: LeanifyResult, extra: AgentRun, wasCached: boolean): void {
  if (extra.costUsd !== undefined) {
    result.costUsd = (wasCached ? 0 : result.costUsd ?? 0) + extra.costUsd;
  }
  if (!extra.tokens) return;
  if (wasCached || !result.tokens) {
    result.tokens = { ...extra.tokens };
  } else {
    result.tokens = {
      input: result.tokens.input + extra.tokens.input,
      output: result.tokens.output + extra.tokens.output,
      cacheRead: (result.tokens.cacheRead ?? 0) + (extra.tokens.cacheRead ?? 0),
      cacheWrite: (result.tokens.cacheWrite ?? 0) + (extra.tokens.cacheWrite ?? 0),
    };
  }
}

export async function runCheck(o: PipelineOptions): Promise<LeanifyResult> {
  const t0 = Date.now();
  const doc = o.doc ?? parseTex(o.texText);
  const target = o.target ?? envAtLine(doc, o.line);
  if (!target) throw new Error(`No theorem-like environment at line ${o.line}. Put the cursor inside a theorem/lemma/proposition/corollary or its proof.`);
  const span = target.proof?.deferred ? `lines ${target.beginLine}-${target.endLine}, proof at ${target.proof.beginLine}-${target.proof.endLine}`
    : `lines ${target.beginLine}-${target.proof?.endLine ?? target.endLine}`;
  o.log(`Checking ${envDisplayName(target)} (${span})`);

  const leanifyDir = path.join(o.workDir, ".leanify");
  const cacheDir = cacheDirFor(o.workDir);
  const agentName = describeAgent(o.config);

  // 1. Cache: certificates and counterexamples are reused whichever model found them; inconclusive
  //    verdicts only if the same model produced them with the same context available.
  let cached: LeanifyResult | undefined;
  if (o.useCache !== false) {
    const c = lookup(cacheDir, doc, target);
    if (c.kind === "stale") o.log(`The cached result is out of date (${c.reasons.join("; ")}): checking again.`);
    else if (c.kind === "hit" && !leanVerified(c.result) && c.result.agent !== agentName)
      o.log(`The cached result (${verdictLabel(c.result)}, by ${c.result.agent}) was inconclusive: checking again with ${agentName}.`);
    else if (c.kind === "hit" && !leanVerified(c.result) && !sameImports(c.result.libraryImports, o.config.library.imports))
      o.log(`The cached result (${verdictLabel(c.result)}) was inconclusive and the library setting has changed since: checking again.`);
    else if (c.kind === "hit") cached = c.result;
  }
  const needProbe = (r: LeanifyResult) => r.verdict === "certified" && o.config.probeUnusedHypotheses && !r.probed;
  const needExplore = (r: LeanifyResult) => r.verdict === "certified" && o.config.explore && !r.explored;
  if (cached && !needProbe(cached) && !needExplore(cached)) {
    o.log("Unchanged since the last check: using the cached result.");
    return { ...cached, fromCache: true, texFile: o.texFile };
  }

  const runner = makeRunner(o.config.runner);
  o.log(`Lean runner: ${runner.describe()}`);
  const library = loadLibrary(o.config, path.dirname(path.resolve(o.texFile)), o.log);
  if (library) o.log(`Library: ${library.imports.join(", ")}${library.summary ? ` (summary of ${library.summary.length} characters)` : " (no summary)"}` +
    `${library.index ? `; library_search over ${library.index.entries.filter((e) => e.kind !== "module").length} declarations` : ""}`);
  const lv = await leanVersion(runner, JSON.stringify(o.config.runner), o.signal);
  o.log(lv.split("\n").join(" | "));
  const axioms = contextAxioms(doc, target);
  const id = newJobId();
  const jobDir = path.join(leanifyDir, "jobs", id);
  fs.mkdirSync(jobDir, { recursive: true });
  ensureGitignore(leanifyDir);
  const job: JobFile = { id, mode: "main", runner: o.config.runner, contextAxioms: axioms.map((a) => ({ name: a.name, texRef: a.texRef })), libraryImports: library?.imports, maxRejections: 3 };
  if (writeIndex(jobDir, library)) job.librarySearch = true;
  fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify(job, null, 2), "utf8");
  o.log(`Job directory: ${jobDir}`);
  const backend = {
    config: o.config, secrets: o.secrets, runner, log: o.log, signal: o.signal,
    mcpServerScript: path.join(o.extensionRoot, "dist", "mcpServer.js"), nodeExecutable: o.nodeExecutable,
  };

  let result: LeanifyResult;
  let cacheable = false;
  if (cached) {
    o.log("The certificate is cached; running the extra checks you have switched on since.");
    result = { ...cached, jobDir };
    cacheable = true;
  } else {
    const prev = o.headStart !== false ? previousCertificate(cacheDir, doc, target) : undefined;
    const headStart = prev && prev.leanCode.length <= MAX_HEAD_START
      ? { leanCode: prev.leanCode, timestamp: prev.timestamp, contextUsed: prev.contextUsed.map((c) => c.axiom) } : undefined;
    if (headStart) o.log(`Head start: the Lean proof certified on ${prev!.timestamp.slice(0, 10)} for an earlier version of this result.`);
    else if (prev) o.log(`An earlier certificate exists but is too long to offer as a head start (${prev.leanCode.length} characters).`);
    const task = buildTask({ texText: o.texText, texFile: path.basename(o.texFile), doc, target, axioms, leanVersion: lv, library, headStart });
    const systemPrompt = fs.readFileSync(path.join(o.extensionRoot, "prompts", "system.md"), "utf8");
    o.log(`Model: ${agentName}`);
    const run = await runBackend({ ...backend, job, jobDir, systemPrompt, task });
    if (o.signal?.aborted) throw new CancelledError();
    // Nothing happened at all (bad key, unreachable server...): an error, not a verdict.
    if (run.error && !fs.existsSync(path.join(jobDir, "attempts")) && !fs.existsSync(path.join(jobDir, "submission.json"))) {
      if (run.authFailed) throw new AuthError(run.error);
      throw new Error(run.error);
    }

    const sub = readJsonValidated(path.join(jobDir, "submission.json"), validateSubmission);
    const ver = readJsonValidated(path.join(jobDir, "verification.json"), validateVerification);
    const base = {
      version: 2 as const, texFile: o.texFile, leanVersion: lv, runner: runner.describe(), jobDir,
      env: {
        id: target.id, kind: target.kind, displayName: envDisplayName(target), label: target.label,
        beginLine: target.beginLine, endLine: target.endLine, proofBeginLine: target.proof?.beginLine, proofEndLine: target.proof?.endLine,
      },
      contextHash: contextHash(doc, target), meaningHash: meaningHash(doc, target), authorNotes: notesFor(doc, target), libraryImports: library?.imports, agent: agentName, tokens: run.tokens, costUsd: run.costUsd, costIsEstimate: run.costIsEstimate,
      timestamp: new Date().toISOString(), seconds: 0, headStartFrom: headStart?.timestamp,
    };
    if (!sub || !ver) {
      // The agent never got a submission accepted: report what we have (not cached).
      const attemptsDir = path.join(jobDir, "attempts");
      const attempts = fs.existsSync(attemptsDir) ? fs.readdirSync(attemptsDir).sort() : [];
      const last = attempts.length ? fs.readFileSync(path.join(attemptsDir, attempts[attempts.length - 1]), "utf8") : "";
      result = {
        ...base, deps: [], verdict: "unformalisable", claimedVerdict: "unformalisable",
        summary: `No result was submitted${run.error ? ` (${run.error})` : ""}. ${run.finalText.slice(0, 500)}`.trim(),
        backTranslation: "", leanCode: last, leanStatement: extractDecl(last, MAIN), leanDefinitions: extractDefinitions(last), contextUsed: [], axioms: [],
        issues: run.error ? [run.error] : [], hypotheses: [], unusedHypotheses: [], suspectedUnused: [], strengthenings: [],
      };
    } else {
      cacheable = true;
      const code = sub.lean_code;
      const contextUsed = ver.contextUsed.map((ax) => {
        const short = ax.replace(/^Leanify\.Context\./, "");
        return { axiom: ax, texRef: axioms.find((a) => a.name === short)?.texRef, leanStatement: extractDecl(code, short, "axiom") };
      });
      const deps = ver.contextUsed.flatMap((ax) => {
        const a = axioms.find((x) => x.name === ax.replace(/^Leanify\.Context\./, ""));
        return a ? [{ id: a.env.id, axiom: ax, texRef: a.texRef, statementHash: statementHash(a.env) }] : [];
      });
      result = {
        ...base, deps, verdict: ver.verdict, claimedVerdict: sub.verdict, summary: sub.summary ?? "",
        backTranslation: sub.back_translation ?? "", formalisationNotes: sub.formalisation_notes,
        leanCode: code, leanStatement: extractDecl(code, MAIN), leanDefinitions: extractDefinitions(code), contextUsed, axioms: ver.axioms, issues: ver.issues,
        firstProblem: ver.verdict === "certified" ? undefined : sub.first_problem,
        hypotheses: sub.hypotheses ?? [], unusedHypotheses: [], suspectedUnused: sub.suspected_unused ?? [],
        strengthenings: (sub.strengthenings ?? []).map((s): Strengthening => ({ description: s.description, verified: false })),
      };
    }
  }

  // 2. Extras on a certificate (fresh or cached).
  if (needProbe(result) && !o.signal?.aborted) {
    const binders = new Set(mainBinderNames(result.leanCode));
    let names = result.hypotheses.map((h) => h.lean_name).filter((n) => binders.has(n));
    if (!names.length) names = [...binders].filter((n) => /^h/.test(n));
    if (names.length) {
      o.log(`Checking which of ${names.length} hypotheses are really needed...`);
      result.unusedHypotheses = await probeUnused(runner, result.leanCode, `${id}_probe`, names, o.signal, o.log, {
        allowedContext: axioms.map((a) => a.name), allowedImports: result.libraryImports,
      });
      o.log(result.unusedHypotheses.length ? `Redundant: ${result.unusedHypotheses.join(", ")}` : "All hypotheses are needed.");
    }
    result.probed = !o.signal?.aborted;
  }
  if (needExplore(result) && !o.signal?.aborted) {
    o.log("Looking for stronger versions...");
    const ejob: JobFile = { ...job, id: `${id}_x`, mode: "explore", libraryImports: result.libraryImports };
    const eDir = path.join(leanifyDir, "jobs", ejob.id);
    fs.mkdirSync(eDir, { recursive: true });
    ejob.librarySearch = writeIndex(eDir, library) || undefined;
    fs.writeFileSync(path.join(eDir, "job.json"), JSON.stringify(ejob, null, 2), "utf8");
    const erun = await runBackend({
      ...backend, job: ejob, jobDir: eDir, systemPrompt: fs.readFileSync(path.join(o.extensionRoot, "prompts", "explore.md"), "utf8"),
      task: buildExploreTask({ texText: o.texText, target, leanCode: result.leanCode, backTranslation: result.backTranslation, leanVersion: lv, library }),
    });
    const er = readJsonValidated(path.join(eDir, "result.json"), validateExploreDisk);
    if (er) {
      result.strengthenings = result.strengthenings.filter((s) => !s.verified).concat((er.submission.strengthenings ?? []).map((s) => ({
        description: s.description, lean_name: s.lean_name, verified: !!(s.lean_name && er.strengtheningOk[s.lean_name]),
      })));
      result.exploreCode = er.submission.lean_code;
    }
    mergeUsage(result, erun, !!cached);
    result.explored = !o.signal?.aborted;
  }

  result.seconds = Math.round((Date.now() - t0) / 100) / 10;
  fs.writeFileSync(path.join(jobDir, "result.json"), JSON.stringify(result, null, 2), "utf8");
  if (cacheable && !o.signal?.aborted) store(cacheDir, doc, target, result);
  return result;
}


function ensureGitignore(dir: string) {
  const p = path.join(dir, ".gitignore");
  if (!fs.existsSync(p)) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(p, "*\n", "utf8"); }
}

export function verdictLabel(r: LeanifyResult): string {
  switch (r.verdict) {
    case "certified": return r.contextUsed.length ? `certified, assuming ${r.contextUsed.length} other result${r.contextUsed.length > 1 ? "s" : ""} of the paper` : "certified";
    case "refuted": return "statement is FALSE (counterexample verified in Lean)";
    case "step_failed": return r.firstProblem ? `problem at line ${r.firstProblem.tex_line} (${r.firstProblem.kind.replace(/_/g, " ")})` : "proof incomplete";
    case "statement_only": return "statement formalised; proof not completed";
    case "unformalisable": return "could not formalise";
    case "rejected": return "result rejected by verification";
  }
}
