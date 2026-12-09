// Independent checks on Lean code produced by the model. Nothing the model *says* is trusted:
// the certificate is whatever Lean itself reports for `leanify_main` / `leanify_counterexample`.

import { LeanRunner, CheckResult } from "./runner";
import { parseAxioms } from "./diagnostics";

export const MAIN = "leanify_main";
export const COUNTEREXAMPLE = "leanify_counterexample";
export const CONTEXT_NS = "Leanify.Context";
export const STANDARD_AXIOMS = new Set(["propext", "Classical.choice", "Quot.sound"]);

/** Replace comments and string literals with spaces (keeping line structure). */
export function stripLeanComments(code: string): string {
  let out = "";
  let i = 0;
  let depth = 0; // nested block comment depth
  while (i < code.length) {
    const c = code[i], n = code[i + 1];
    if (depth > 0) {
      if (c === "/" && n === "-") { depth++; out += "  "; i += 2; continue; }
      if (c === "-" && n === "/") { depth--; out += "  "; i += 2; continue; }
      out += c === "\n" ? "\n" : " "; i++; continue;
    }
    if (c === "/" && n === "-") { depth = 1; out += "  "; i += 2; continue; }
    if (c === "-" && n === "-") {
      while (i < code.length && code[i] !== "\n") { out += " "; i++; }
      continue;
    }
    if (c === '"') {
      out += " "; i++;
      while (i < code.length && code[i] !== '"') {
        if (code[i] === "\\") { out += " "; i++; }
        out += code[i] === "\n" ? "\n" : " "; i++;
      }
      out += " "; i++; continue;
    }
    out += c; i++;
  }
  return out;
}

export interface StaticIssue { line: number; message: string }

const FORBIDDEN: [RegExp, string][] = [
  [/\badmit\b/, "`admit`"],
  [/\bnative_decide\b/, "`native_decide` (trusts the compiler)"],
  [/\bdecide\s*\+\s*native\b/, "`decide +native` (trusts the compiler)"],
  [/\bofReduceBool\b|\btrustCompiler\b/, "compiler-trusting axiom"],
  [/\bimplemented_by\b|\bextern\b/, "`implemented_by`/`extern`"],
  [/\bunsafe\b/, "`unsafe`"],
  [/\bpartial\s+def\b/, "`partial def`"],
  [/\bset_option\s+(debug\.|backward\.|pp\.)/, "suspicious `set_option`"],
  [/\b(elab|elab_rules|macro_rules|syntax|declare_syntax_cat|run_cmd|run_elab|run_meta|initialize|builtin_initialize)\b/, "metaprogramming command"],
  [/^\s*(local\s+|scoped\s+)?macro\b/, "metaprogramming command (`macro`)"],
  [/#eval\b|#exit\b/, "`#eval`/`#exit`"],
  [/\baddDecl\b|\bmodifyEnv\b/, "environment manipulation"],
  [/\bopaque\b/, "`opaque`"],
];

/**
 * Static scan for constructs that could fake a proof. `sorry` is not flagged here: it is
 * allowed in partial results, and `#print axioms` (sorryAx) is the authority on it.
 */
export function staticCheck(code: string): StaticIssue[] {
  const issues: StaticIssue[] = [];
  const lines = stripLeanComments(code).split("\n");
  const nsStack: string[] = [];
  let seenNonImport = false;
  lines.forEach((l, i) => {
    if (/^\s*import\b/.test(l)) {
      if (seenNonImport) return; // Lean itself rejects late imports
      for (const m of l.trim().split(/\s+/).slice(1))
        if (!/^(Mathlib|Batteries|Aesop|Qq|Plausible|ProofWidgets|Lean|Init|Std)(\.|$)/.test(m))
          issues.push({ line: i + 1, message: `import of non-library module ${m}` });
      return;
    }
    if (l.trim()) seenNonImport = true;
    const ns = /^\s*namespace\s+([\w.]+)/.exec(l);
    if (ns) nsStack.push(ns[1]);
    const end = /^\s*end\s+([\w.]+)\s*$/.exec(l);
    if (end && nsStack.length && nsStack[nsStack.length - 1] === end[1]) nsStack.pop();
    if (/^\s*(@\[[^\]]*\]\s*)?((private|protected|noncomputable)\s+)*axiom\b/.test(l) && nsStack.join(".") !== CONTEXT_NS)
      issues.push({ line: i + 1, message: `\`axiom\` outside namespace ${CONTEXT_NS}` });
    for (const [re, what] of FORBIDDEN) if (re.test(l)) issues.push({ line: i + 1, message: `forbidden: ${what}` });
  });
  if (!new RegExp(`\\btheorem\\s+${MAIN}\\b`).test(lines.join("\n")))
    issues.push({ line: 1, message: `no \`theorem ${MAIN}\` found` });
  return issues;
}

export type Verdict =
  | "certified"            // leanify_main compiles, no sorry, only standard axioms (+ possibly context results)
  | "refuted"              // leanify_counterexample (negation of the statement) compiles sorry-free
  | "step_failed"          // statement compiles; proof has a sorry'd/failing step
  | "statement_only"       // statement compiles, proof not completed (e.g. missing Mathlib API, budget)
  | "unformalisable"       // no compiling statement could be produced
  | "rejected";            // the code broke the rules, or does not compile

export interface VerifyOutcome {
  verdict: Verdict;
  compiled: boolean;
  usesSorry: boolean;
  axioms: string[];               // axioms of leanify_main
  contextUsed: string[];          // Leanify.Context.* axioms the verdict depends on
  issues: string[];               // human-readable problems found by verification
  check: CheckResult;
}

const okAxioms = (ax: string[]) => ax.every((a) => STANDARD_AXIOMS.has(a) || a.startsWith(CONTEXT_NS + "."));

/**
 * Compile `code` (plus `#print axioms` for the main theorem and, if present, the counterexample)
 * and decide what has actually been proved. Full verdicts (certified/refuted) come only from
 * Lean; `claimed` merely chooses between the partial verdicts when nothing is fully proved.
 */
export async function verifyCode(
  runner: LeanRunner, code: string, name: string, claimed: Verdict, signal?: AbortSignal,
): Promise<VerifyOutcome> {
  const issues: string[] = [];
  const statics = staticCheck(code);
  for (const s of statics) issues.push(`line ${s.line}: ${s.message}`);

  const hasCex = new RegExp(`\\btheorem\\s+${COUNTEREXAMPLE}\\b`).test(stripLeanComments(code));
  const full = code.replace(/\s*$/, "") + `\n\n#print axioms ${MAIN}\n` + (hasCex ? `#print axioms ${COUNTEREXAMPLE}\n` : "");
  const check = await runner.check(full, name, signal);
  const errors = check.diagnostics.filter((d) => d.severity === "error");
  const compiled = !check.timedOut && check.exitCode === 0 && errors.length === 0;
  const axiomsMap = parseAxioms(check.diagnostics.map((d) => d.message).join("\n"));
  const axioms = axiomsMap.get(MAIN) ?? [];
  const cexAxioms = axiomsMap.get(COUNTEREXAMPLE);
  const usesSorry = axioms.includes("sorryAx");
  const foreign = [...axioms, ...(cexAxioms ?? [])].filter(
    (a) => !STANDARD_AXIOMS.has(a) && a !== "sorryAx" && !a.startsWith(CONTEXT_NS + "."));

  if (check.timedOut) issues.push("Lean timed out");
  if (check.exitCode === 255 || check.exitCode === -1) issues.push(`could not run Lean (exit ${check.exitCode}): ${check.output.slice(0, 300)}`);
  for (const e of errors.slice(0, 5)) issues.push(`Lean error at line ${e.line}: ${e.message.split("\n")[0]}`);
  if (compiled && !axiomsMap.has(MAIN)) issues.push(`could not read the axioms of ${MAIN}`);
  if (foreign.length) issues.push(`non-standard axioms: ${foreign.join(", ")}`);

  let verdict: Verdict;
  let contextUsed = axioms.filter((a) => a.startsWith(CONTEXT_NS + "."));
  if (statics.length || foreign.length) verdict = "rejected";
  else if (!compiled) verdict = claimed === "unformalisable" ? "unformalisable" : "rejected";
  else if (!axiomsMap.has(MAIN)) verdict = "rejected";
  else if (cexAxioms && !cexAxioms.includes("sorryAx") && okAxioms(cexAxioms)) {
    verdict = "refuted";
    contextUsed = cexAxioms.filter((a) => a.startsWith(CONTEXT_NS + "."));
  } else if (!usesSorry && okAxioms(axioms)) verdict = "certified";
  else if (claimed === "certified" || claimed === "refuted") {
    verdict = "step_failed";
    issues.push(`claimed ${claimed}, but Lean says it still depends on sorry`);
  } else verdict = claimed === "statement_only" ? "statement_only" : "step_failed";

  return { verdict, compiled, usesSorry, axioms, contextUsed, issues, check };
}

// ---------------------------------------------------------------- unused hypotheses

const OPEN = "([{⦃";   // ( [ { ⦃
const CLOSE = ")]}⦄";

/** Locate the signature of `theorem leanify_main` (just after the name, up to the top-level `:=`). */
function mainSignatureSpan(code: string): { start: number; end: number } | undefined {
  const clean = stripLeanComments(code);
  const m = new RegExp(`\\btheorem\\s+${MAIN}\\b`).exec(clean);
  if (!m) return undefined;
  let depth = 0;
  for (let i = m.index + m[0].length; i < clean.length - 1; i++) {
    const c = clean[i];
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) depth--;
    else if (depth === 0 && c === ":" && clean[i + 1] === "=") return { start: m.index + m[0].length, end: i };
  }
  return undefined;
}

/** Iterate over the top-level binders of the main signature. */
function binders(sig: string): { start: number; end: number; open: string; names: string[]; rest: string }[] {
  const out = [];
  let i = 0;
  while (i < sig.length) {
    const oi = OPEN.indexOf(sig[i]);
    if (oi < 0) { if (sig[i] === ":" ) break; i++; continue; } // ':' at top level = start of the conclusion
    let depth = 0, j = i;
    for (; j < sig.length; j++) {
      if (OPEN.includes(sig[j])) depth++;
      else if (CLOSE.includes(sig[j]) && --depth === 0) break;
    }
    const inner = sig.slice(i + 1, j);
    const colon = inner.indexOf(":");
    const names = colon < 0 ? [] : inner.slice(0, colon).trim().split(/\s+/).filter(Boolean);
    out.push({ start: i, end: j + 1, open: sig[i], names, rest: colon < 0 ? inner : inner.slice(colon) });
    i = j + 1;
  }
  return out;
}

/** Remove binder `name` from the main theorem's signature; undefined if not found. */
export function dropHypothesis(code: string, name: string): string | undefined {
  const span = mainSignatureSpan(code);
  if (!span) return undefined;
  const sig = code.slice(span.start, span.end);
  for (const b of binders(sig)) {
    if (!b.names.includes(name)) continue;
    const keep = b.names.filter((x) => x !== name);
    const close = CLOSE[OPEN.indexOf(b.open)];
    const repl = keep.length ? `${b.open}${keep.join(" ")} ${b.rest}${close}` : "";
    return code.slice(0, span.start) + sig.slice(0, b.start) + repl + sig.slice(b.end) + code.slice(span.end);
  }
  return undefined;
}

/**
 * Insert `set_option autoImplicit false` after the imports. Without it, deleting a variable
 * binder such as `(n : ℕ)` lets Lean re-bind `n` automatically, so the probe would wrongly
 * call it redundant.
 */
export function disableAutoImplicit(code: string): string {
  const lines = code.split("\n");
  const clean = stripLeanComments(code).split("\n");
  let last = -1;
  for (let i = 0; i < clean.length; i++) {
    if (/^\s*import\b/.test(clean[i])) last = i;
    else if (clean[i].trim()) break;
  }
  lines.splice(last + 1, 0, "set_option autoImplicit false");
  return lines.join("\n");
}

/** Names bound by the explicit/implicit binders of the main theorem. */
export function mainBinderNames(code: string): string[] {
  const span = mainSignatureSpan(code);
  if (!span) return [];
  return binders(code.slice(span.start, span.end)).flatMap((b) => b.names).filter((n) => n !== "_");
}

/**
 * For each named hypothesis, recompile with that binder deleted. If the proof still goes
 * through (sorry-free), the hypothesis is redundant: the result holds without it.
 */
export async function probeUnused(
  runner: LeanRunner, code: string, baseName: string, hyps: string[], signal?: AbortSignal,
  log?: (s: string) => void,
): Promise<string[]> {
  const redundant: string[] = [];
  for (const h of hyps) {
    if (signal?.aborted) break;
    const dropped = dropHypothesis(code, h);
    if (!dropped) { log?.(`(could not locate binder ${h})`); continue; }
    const variant = disableAutoImplicit(dropped);
    log?.(`probing hypothesis ${h} ...`);
    const out = await verifyCode(runner, variant, `${baseName}_drop_${h}`, "certified", signal);
    log?.(`  without ${h}: ${out.verdict}`);
    if (out.verdict === "certified") redundant.push(h);
  }
  return redundant;
}

/** Check extra theorems leanify_strong_<k>: which compile sorry-free with allowed axioms. */
export async function verifyStrengthenings(
  runner: LeanRunner, code: string, name: string, keys: string[], signal?: AbortSignal,
): Promise<{ ok: Map<string, boolean>; issues: string[] }> {
  const ok = new Map<string, boolean>();
  const statics = staticCheck(code);
  if (statics.length) {
    for (const k of keys) ok.set(k, false);
    return { ok, issues: statics.map((s) => `line ${s.line}: ${s.message}`) };
  }
  const full = code.replace(/\s*$/, "") + "\n\n" + keys.map((k) => `#print axioms ${k}`).join("\n") + "\n";
  const check = await runner.check(full, name, signal);
  const ax = parseAxioms(check.diagnostics.map((d) => d.message).join("\n"));
  const compiled = check.exitCode === 0 && !check.diagnostics.some((d) => d.severity === "error");
  for (const k of keys) {
    const a = ax.get(k);
    ok.set(k, compiled && !!a && !a.includes("sorryAx") && okAxioms(a));
  }
  return { ok, issues: compiled ? [] : ["strengthening file did not compile"] };
}
