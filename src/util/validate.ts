// Runtime validators for JSON read back from disk (cache files, job outputs, config files).

import { LeanifyResult, Submission } from "../agent/types";
import { Verdict } from "../lean/verify";

const ALL_VERDICTS = new Set<string>(["certified", "refuted", "step_failed", "statement_only", "unformalisable", "rejected"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);

export interface VerificationDisk {
  verdict: Verdict;
  axioms: string[];
  contextUsed: string[];
  issues: string[];
}

export function validateVerification(raw: unknown): VerificationDisk | undefined {
  if (!isObj(raw)) return undefined;
  if (!isStr(raw.verdict) || !ALL_VERDICTS.has(raw.verdict)) return undefined;
  if (!isStrArr(raw.axioms) || !isStrArr(raw.contextUsed) || !isStrArr(raw.issues)) return undefined;
  return {
    verdict: raw.verdict as Verdict,
    axioms: raw.axioms,
    contextUsed: raw.contextUsed,
    issues: raw.issues,
  };
}

export function validateSubmission(raw: unknown): Submission | undefined {
  if (!isObj(raw)) return undefined;
  if (!isStr(raw.verdict) || !ALL_VERDICTS.has(raw.verdict)) return undefined;
  if (!isStr(raw.lean_code) || !isStr(raw.back_translation) || !isStr(raw.summary)) return undefined;
  return raw as unknown as Submission;
}

export function validateExploreDisk(raw: unknown): { submission: Submission; strengtheningOk: Record<string, boolean> } | undefined {
  if (!isObj(raw)) return undefined;
  const sub = validateSubmission(raw.submission);
  if (!sub || !isObj(raw.strengtheningOk)) return undefined;
  const ok: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(raw.strengtheningOk)) ok[k] = Boolean(v);
  return { submission: sub, strengtheningOk: ok };
}

/** Validate the structural invariants of a cached `LeanifyResult` before trusting/rendering it. */
export function validateCachedResult(raw: unknown): LeanifyResult | undefined {
  if (!isObj(raw) || raw.version !== 2) return undefined;
  if (!isStr(raw.verdict) || !ALL_VERDICTS.has(raw.verdict)) return undefined;
  if (!isStr(raw.claimedVerdict) || !ALL_VERDICTS.has(raw.claimedVerdict)) return undefined;
  if (!isStr(raw.texFile) || !isStr(raw.summary) || !isStr(raw.backTranslation) || !isStr(raw.leanCode)) return undefined;
  if (!isStr(raw.leanStatement) || !isStr(raw.leanDefinitions) || !isStr(raw.leanVersion) || !isStr(raw.runner)) return undefined;
  if (!isStr(raw.jobDir) || !isStr(raw.timestamp) || !isNum(raw.seconds)) return undefined;
  if (!isObj(raw.env) || !isStr(raw.env.id) || !isStr(raw.env.kind) || !isStr(raw.env.displayName) || !isNum(raw.env.beginLine) || !isNum(raw.env.endLine))
    return undefined;
  if (!Array.isArray(raw.deps) || !Array.isArray(raw.contextUsed) || !isStrArr(raw.axioms) || !isStrArr(raw.issues))
    return undefined;
  if (!Array.isArray(raw.hypotheses) || !isStrArr(raw.unusedHypotheses) || !isStrArr(raw.suspectedUnused) || !Array.isArray(raw.strengthenings))
    return undefined;
  for (const d of raw.deps) {
    if (!isObj(d) || !isStr(d.id) || !isStr(d.axiom) || !isStr(d.statementHash)) return undefined;
  }
  for (const h of raw.hypotheses) {
    if (!isObj(h) || !isStr(h.lean_name) || !isStr(h.tex) || (h.tex_line !== undefined && !isNum(h.tex_line))) return undefined;
  }
  if (raw.firstProblem !== undefined) {
    const fp = raw.firstProblem;
    if (!isObj(fp) || !isNum(fp.tex_line) || !isStr(fp.kind) || !isStr(fp.explanation)) return undefined;
  }
  if (raw.authorNotes !== undefined) {
    if (!Array.isArray(raw.authorNotes) || !raw.authorNotes.every((n) => isObj(n) && isNum(n.line) && isStr(n.text))) return undefined;
  }
  if (raw.libraryImports !== undefined && !isStrArr(raw.libraryImports)) return undefined;
  return raw as unknown as LeanifyResult;
}
