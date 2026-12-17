// Independent checks on Lean code produced by the model. Nothing the model *says* is trusted:
// the certificate is whatever Lean itself reports for `leanify_main` / `leanify_counterexample`.

import { LeanRunner, CheckResult } from "./runner";
import { parseAxiomsFromDiagnostics } from "./diagnostics";

export const MAIN = "leanify_main";
export const COUNTEREXAMPLE = "leanify_counterexample";
export const CONTEXT_NS = "Leanify.Context";
export const STANDARD_AXIOMS = new Set(["propext", "Classical.choice", "Quot.sound"]);
export const LEAN_IDENT = /^[A-Za-z_][A-Za-z0-9_']*$/;

const IDENT_CHAR = /[A-Za-z0-9_'\u00C0-\uFFFF]/;

/** Replace comments, string literals, raw strings and char literals with spaces (keeping line structure). */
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
    // Raw string literals: r#"..."#, r##"..."##, ...
    if (c === "r" && (i === 0 || !IDENT_CHAR.test(code[i - 1]))) {
      let h = i + 1;
      while (code[h] === "#") h++;
      if (h > i + 1 && code[h] === '"') {
        const hashes = "#".repeat(h - i - 1);
        const close = '"' + hashes;
        out += " ".repeat(h - i + 1);
        i = h + 1;
        while (i < code.length && !code.startsWith(close, i)) {
          out += code[i] === "\n" ? "\n" : " "; i++;
        }
        if (code.startsWith(close, i)) { out += " ".repeat(close.length); i += close.length; }
        continue;
      }
    }
    // Character literals: 'a', '\'', '"', '\x41', '\u0041' (must not follow an identifier char, to leave x' primes alone)
    if (c === "'" && (i === 0 || !IDENT_CHAR.test(code[i - 1]))) {
      const m = /^'(?:\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|[^\n])|[^'\\\n])'/.exec(code.slice(i, i + 10));
      if (m) { out += " ".repeat(m[0].length); i += m[0].length; continue; }
    }
    if (c === '"') {
      out += " "; i++;
      while (i < code.length && code[i] !== '"') {
        if (code[i] === "\\") { out += " "; i++; if (i >= code.length) break; }
        out += code[i] === "\n" ? "\n" : " "; i++;
      }
      if (i < code.length) { out += " "; i++; }
      continue;
    }
    out += c; i++;
  }
  return out;
}

export interface StaticIssue { line: number; message: string }

const FORBIDDEN: [RegExp, string][] = [
  [/\badmit\b/g, "`admit`"],
  [/\bnative_decide\b/g, "`native_decide` (trusts the compiler)"],
  [/\bdecide\s*\+\s*native\b/g, "`decide +native` (trusts the compiler)"],
  [/\bofReduceBool\b|\btrustCompiler\b/g, "compiler-trusting axiom"],
  [/\bimplemented_by\b|\bextern\b/g, "`implemented_by`/`extern`"],
  [/\bunsafe\b/g, "`unsafe`"],
  [/\bpartial\s+def\b/g, "`partial def`"],
  [/\bset_option\s+(?:debug\.|backward\.|pp\.)/g, "suspicious `set_option`"],
  [/\b(?:elab|elab_rules|macro_rules|syntax|declare_syntax_cat|run_cmd|run_elab|run_meta|initialize|builtin_initialize)\b/g, "metaprogramming command"],
  [/(?:^|[;\n])\s*(?:(?:local|scoped)\s+)*macro\b/gm, "metaprogramming command (`macro`)"],
  [/#eval\b|#exit\b/g, "`#eval`/`#exit`"],
  [/\baddDecl\b|\bmodifyEnv\b/g, "environment manipulation"],
  [/\bopaque\b/g, "`opaque`"],
];

function lineOfIndex(text: string, idx: number): number {
  let line = 1;
  for (let i = 0; i < idx; i++) if (text[i] === "\n") line++;
  return line;
}

/**
 * Static scan for constructs that could fake a proof. `sorry` is not flagged here: it is
 * allowed in partial results, and `#print axioms` (sorryAx) is the authority on it.
 */
export function staticCheck(code: string, opts?: { allowedImports?: readonly string[] }): StaticIssue[] {
  const extra = opts?.allowedImports ?? [];
  const importAllowed = (m: string) =>
    /^(Mathlib|Batteries|Aesop|Qq|Plausible|ProofWidgets|Lean|Init|Std)(\.|$)/.test(m) ||
    extra.some((x) => m === x || m.startsWith(x + "."));
  const issues: StaticIssue[] = [];
  const clean = stripLeanComments(code);
  const lines = clean.split("\n");
  const scopes: { kind: "namespace" | "section"; name?: string; hasVar?: boolean }[] = [];
  let topHasVar = false;
  let seenNonImport = false;
  let foundMain = false;
  const currentNs = () => scopes.filter((s) => s.kind === "namespace" && s.name).map((s) => s.name!).join(".");

  lines.forEach((l, i) => {
    if (/^\s*import\b/.test(l)) {
      if (seenNonImport) return; // Lean itself rejects late imports
      for (const m of l.trim().split(/\s+/).slice(1))
        if (!importAllowed(m))
          issues.push({ line: i + 1, message: `import of non-library module ${m}` + (extra.length ? ` (allowed: Mathlib and ${extra.join(", ")})` : "") });
      return;
    }
    if (l.trim()) seenNonImport = true;

    const ns = /^\s*namespace\s+([\w.]+)/.exec(l);
    if (ns) for (const part of ns[1].split(".")) scopes.push({ kind: "namespace", name: part });

    const sec = /^\s*(?:noncomputable\s+)?section(?:\s+([\w.]+))?\s*$/.exec(l);
    if (sec) scopes.push({ kind: "section", name: sec[1] });

    const end = /^\s*end(?:\s+([\w.]+))?\s*$/.exec(l);
    if (end) {
      if (!end[1]) {
        if (scopes.length) scopes.pop();
      } else {
        const parts = end[1].split(".").reverse();
        for (const p of parts) {
          if (scopes.length && scopes[scopes.length - 1].name === p) scopes.pop();
        }
      }
    }

    if (/(?:^|;)\s*variables?\b/.test(l)) {
      if (scopes.length) scopes[scopes.length - 1].hasVar = true;
      else topHasVar = true;
    }

    if (/(?:^|;)\s*(?:@\[[^\]]*\]\s*)*(?:(?:private|protected|noncomputable|local|scoped)\s+)*axiom\b/.test(l) && currentNs() !== CONTEXT_NS)
      issues.push({ line: i + 1, message: `\`axiom\` outside namespace ${CONTEXT_NS}` });

    if (new RegExp(`\\btheorem\\s+${MAIN}\\b`).test(l)) {
      foundMain = true;
      if (currentNs() !== "")
        issues.push({ line: i + 1, message: `\`theorem ${MAIN}\` must be top-level (not inside namespace ${currentNs()})` });
      if (topHasVar || scopes.some((s) => s.hasVar))
        issues.push({ line: i + 1, message: `\`theorem ${MAIN}\` must not depend on \`variable\` declarations; write all binders explicitly` });
    }
  });

  if (scopes.some((s) => s.kind === "namespace"))
    issues.push({ line: lines.length, message: `unclosed namespace ${currentNs()}` });

  for (const [re, what] of FORBIDDEN) {
    re.lastIndex = 0;
    for (let m; (m = re.exec(clean)); ) {
      issues.push({ line: lineOfIndex(clean, m.index), message: `forbidden: ${what}` });
    }
  }
  if (!foundMain)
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

export interface VerifyOptions {
  /** Allowed short (or fully-qualified `Leanify.Context.*`) context axiom names. When provided, any other `Leanify.Context.*` axiom is rejected. */
  allowedContext?: Iterable<string>;
  /** Modules of the author's library (and their submodules) that may be imported besides Mathlib. */
  allowedImports?: readonly string[];
}

function makeAxiomAllowlist(opts?: VerifyOptions) {
  const allowed = opts?.allowedContext !== undefined
    ? new Set([...opts.allowedContext].map((s) => (s.startsWith(CONTEXT_NS + ".") ? s : `${CONTEXT_NS}.${s}`)))
    : undefined;
  const isAllowedContext = (a: string) => a.startsWith(CONTEXT_NS + ".") && (allowed === undefined || allowed.has(a));
  const okAxioms = (ax: string[]) => ax.every((a) => STANDARD_AXIOMS.has(a) || isAllowedContext(a));
  return { isAllowedContext, okAxioms };
}

/**
 * Build the verification commands (`#print axioms` + optional extra lines) either as a standalone
 * Lean module importing `moduleName` (isolated harness) or appended after `baseLines` (fallback).
 */
function buildVerificationHarness(
  decls: string[],
  opts: { moduleName?: string; baseLines?: number; extraLines?: string[] },
): { text: string; printLines: Set<number>; extraStartLine?: number } {
  const lines: string[] = [];
  const offset = opts.baseLines ?? 0;
  if (opts.moduleName) lines.push(`import ${opts.moduleName}`);
  lines.push("");
  const printLines = new Set<number>();
  for (const d of decls) {
    lines.push(`#print axioms _root_.${d}`);
    printLines.add(offset + lines.length);
  }
  let extraStartLine: number | undefined;
  if (opts.extraLines?.length) {
    extraStartLine = offset + lines.length + 1;
    lines.push(...opts.extraLines);
  }
  return { text: lines.join("\n") + "\n", printLines, extraStartLine };
}

/**
 * Compile `code` and verify `leanify_main` (and, if present, `leanify_counterexample` plus a
 * kernel check that it refutes `leanify_main`). When the runner supports `checkWithHarness`, the
 * verifier runs in a separate Lean file importing the compiled submission so nothing in the
 * submission can interfere with `#print axioms` or the refutation check.
 */
export async function verifyCode(
  runner: LeanRunner, code: string, name: string, claimed: Verdict, signal?: AbortSignal, opts?: VerifyOptions,
): Promise<VerifyOutcome> {
  const issues: string[] = [];
  const statics = staticCheck(code, opts);
  for (const s of statics) issues.push(`line ${s.line}: ${s.message}`);

  const clean = stripLeanComments(code);
  const hasCex = new RegExp(`\\btheorem\\s+${COUNTEREXAMPLE}\\b`).test(clean);
  const decls = hasCex ? [MAIN, COUNTEREXAMPLE] : [MAIN];
  const refutationLines = hasCex ? [
    `set_option linter.unusedTactic false in set_option linter.unreachableTactic false in`,
    `private theorem _leanify_verify_refutes : False := by ` +
      `first | exact _root_.${COUNTEREXAMPLE} _root_.${MAIN} ` +
      `| exact _root_.${COUNTEREXAMPLE} (@_root_.${MAIN}) ` +
      `| (apply _root_.${COUNTEREXAMPLE}; intros; apply _root_.${MAIN} <;> assumption)`,
  ] : undefined;

  let check: CheckResult;
  let axiomCheck: CheckResult;
  let printLines: Set<number>;
  let refutesLine: number | undefined;
  let refutesFailed = false;

  if (runner.checkWithHarness) {
    let harnessMeta: { printLines: Set<number>; extraStartLine?: number } = { printLines: new Set() };
    const both = await runner.checkWithHarness(code, name, (mod) => {
      const h = buildVerificationHarness(decls, { moduleName: mod, extraLines: refutationLines });
      harnessMeta = h;
      return h.text;
    }, signal);
    const sub = both.submission;
    const har = both.harness;
    printLines = harnessMeta.printLines;
    refutesLine = harnessMeta.extraStartLine;
    axiomCheck = har ?? sub;
    const harErrors = har?.diagnostics.filter((d) => d.severity === "error") ?? [];
    refutesFailed = !!(hasCex && refutesLine !== undefined && harErrors.some((e) => e.line >= refutesLine!));
    // Combine submission + harness results for reporting while keeping submission diagnostics cleanly separated.
    check = har ? {
      exitCode: sub.exitCode !== 0 ? sub.exitCode : har.exitCode,
      timedOut: sub.timedOut || har.timedOut,
      output: [sub.output, har.output].filter(Boolean).join("\n"),
      diagnostics: [...sub.diagnostics, ...har.diagnostics],
      relPath: sub.relPath,
      seconds: sub.seconds + har.seconds,
    } : sub;
  } else {
    const trimmed = code.replace(/\s*$/, "");
    const h = buildVerificationHarness(decls, { baseLines: trimmed.split("\n").length, extraLines: refutationLines });
    printLines = h.printLines;
    refutesLine = h.extraStartLine;
    check = await runner.check(trimmed + "\n" + h.text, name, signal);
    axiomCheck = check;
    refutesFailed = !!(hasCex && refutesLine !== undefined && check.diagnostics.some((d) => d.severity === "error" && d.line >= refutesLine!));
  }

  const errors = check.diagnostics.filter((d) => d.severity === "error");
  const compiled = !check.timedOut && check.exitCode === 0 && errors.length === 0;
  const axiomsMap = parseAxiomsFromDiagnostics(axiomCheck.diagnostics, printLines);
  const axioms = axiomsMap.get(MAIN) ?? [];
  const cexAxioms = axiomsMap.get(COUNTEREXAMPLE);
  const usesSorry = axioms.includes("sorryAx");
  const { isAllowedContext, okAxioms } = makeAxiomAllowlist(opts);
  const foreign = [...new Set([...axioms, ...(cexAxioms ?? [])].filter(
    (a) => !STANDARD_AXIOMS.has(a) && a !== "sorryAx" && !isAllowedContext(a)))];

  if (check.timedOut) issues.push("Lean timed out");
  if (check.exitCode === 255 || check.exitCode === -1) issues.push(`could not run Lean (exit ${check.exitCode}): ${check.output.slice(0, 300)}`);
  if (refutesFailed)
    issues.push(`${COUNTEREXAMPLE} does not refute ${MAIN} (it must prove ¬ (<statement of ${MAIN}>))`);
  for (const e of errors.slice(0, 5)) issues.push(`Lean error at line ${e.line}: ${e.message.split("\n")[0]}`);
  if (compiled && !axiomsMap.has(MAIN)) issues.push(`could not read the axioms of ${MAIN}`);
  if (foreign.length) issues.push(`non-standard or unlisted axioms: ${foreign.join(", ")}`);

  let verdict: Verdict;
  let contextUsed = axioms.filter((a) => isAllowedContext(a));
  if (statics.length || foreign.length) verdict = "rejected";
  else if (!compiled) verdict = claimed === "unformalisable" ? "unformalisable" : "rejected";
  else if (!axiomsMap.has(MAIN)) verdict = "rejected";
  else if (cexAxioms && !cexAxioms.includes("sorryAx") && okAxioms(cexAxioms)) {
    verdict = "refuted";
    contextUsed = cexAxioms.filter((a) => isAllowedContext(a));
  } else if (!usesSorry && okAxioms(axioms) && claimed === "unformalisable") {
    // Lean proves leanify_main, but the submission says the paper's result could not be stated, so
    // leanify_main is a stand-in (a placeholder such as `True`, one step of the proof, a substitute).
    // Proving a stand-in certifies nothing about the paper. (A modest step_failed / statement_only
    // claim with a complete proof of a faithful statement is still upgraded below.)
    verdict = "unformalisable";
    issues.push(`Lean proves ${MAIN} without sorry, but the submission says the result could not be formalised, so ${MAIN} is a stand-in and nothing is certified`);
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

/**
 * Locate the header of `keyword name ...` (up to top-level `:=`, or for `axiom` up to the next
 * unindented/blank line). Returns `declStart` (start of `keyword`), `afterName` (right after `name`),
 * and `end` (before `:=` or end of axiom statement).
 */
export function declHeaderSpan(
  code: string, name: string, keyword = "theorem",
): { declStart: number; afterName: number; end: number } | undefined {
  const clean = stripLeanComments(code);
  const escName = name.replace(/[.']/g, (c) => "\\" + c);
  const m = new RegExp(`\\b${keyword}\\s+${escName}(?![\\w'.])`).exec(clean);
  if (!m) return undefined;
  let depth = 0;
  for (let i = m.index + m[0].length; i < clean.length; i++) {
    const c = clean[i];
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) depth--;
    else if (depth === 0 && c === ":" && clean[i + 1] === "=")
      return { declStart: m.index, afterName: m.index + m[0].length, end: i };
    else if (keyword === "axiom" && c === "\n" && depth === 0 && !/^[ \t]+\S/.test(clean.slice(i + 1, i + 200)))
      return { declStart: m.index, afterName: m.index + m[0].length, end: i };
  }
  return keyword === "axiom" ? { declStart: m.index, afterName: m.index + m[0].length, end: clean.length } : undefined;
}

/** Locate the signature of `theorem leanify_main` (just after the name, up to the top-level `:=`). */
function mainSignatureSpan(code: string): { start: number; end: number } | undefined {
  const s = declHeaderSpan(code, MAIN, "theorem");
  return s ? { start: s.afterName, end: s.end } : undefined;
}

const BINDER_IDENT = /^[A-Za-z_\u00C0-\uFFFF][A-Za-z0-9_'\u00C0-\uFFFF]*$/;

/** Find the first top-level `:` inside a binder (ignoring `:` nested in parens/brackets). */
function topLevelColon(inner: string): number {
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (OPEN.includes(c)) depth++;
    else if (CLOSE.includes(c)) depth--;
    else if (depth === 0 && c === ":") return i;
  }
  return -1;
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
    const colon = topLevelColon(inner);
    const rawNames = colon < 0 ? [] : inner.slice(0, colon).trim().split(/\s+/).filter(Boolean);
    const names = rawNames.length && rawNames.every((n) => BINDER_IDENT.test(n)) ? rawNames : [];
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
  log?: (s: string) => void, opts?: VerifyOptions,
): Promise<string[]> {
  const redundant: string[] = [];
  for (const h of hyps) {
    if (signal?.aborted) break;
    const dropped = dropHypothesis(code, h);
    if (!dropped) { log?.(`(could not locate binder ${h})`); continue; }
    const variant = disableAutoImplicit(dropped);
    log?.(`probing hypothesis ${h} ...`);
    const out = await verifyCode(runner, variant, `${baseName}_drop_${h}`, "certified", signal, opts);
    log?.(`  without ${h}: ${out.verdict}`);
    if (out.verdict === "certified") redundant.push(h);
  }
  return redundant;
}

/** Check extra theorems leanify_strong_<k>: which compile sorry-free with allowed axioms. */
export async function verifyStrengthenings(
  runner: LeanRunner, code: string, name: string, keys: string[], signal?: AbortSignal, opts?: VerifyOptions,
): Promise<{ ok: Map<string, boolean>; issues: string[] }> {
  const ok = new Map<string, boolean>();
  const statics = staticCheck(code, opts);
  if (statics.length) {
    for (const k of keys) ok.set(k, false);
    return { ok, issues: statics.map((s) => `line ${s.line}: ${s.message}`) };
  }
  const issues: string[] = [];
  const validKeys: string[] = [];
  for (const k of keys) {
    if (!LEAN_IDENT.test(k)) {
      ok.set(k, false);
      issues.push(`invalid strengthening theorem name: ${JSON.stringify(k)}`);
    } else {
      validKeys.push(k);
    }
  }
  if (!validKeys.length) return { ok, issues };

  let axiomCheck: CheckResult;
  let printLines: Set<number>;
  let compiled: boolean;
  if (runner.checkWithHarness) {
    let harnessLines = new Set<number>();
    const both = await runner.checkWithHarness(code, name, (mod) => {
      const h = buildVerificationHarness(validKeys, { moduleName: mod });
      harnessLines = h.printLines;
      return h.text;
    }, signal);
    printLines = harnessLines;
    const subOk = !both.submission.timedOut && both.submission.exitCode === 0 && !both.submission.diagnostics.some((d) => d.severity === "error");
    const harOk = !!both.harness && !both.harness.timedOut && both.harness.exitCode === 0 && !both.harness.diagnostics.some((d) => d.severity === "error");
    compiled = subOk && harOk;
    axiomCheck = both.harness ?? both.submission;
  } else {
    const trimmed = code.replace(/\s*$/, "");
    const h = buildVerificationHarness(validKeys, { baseLines: trimmed.split("\n").length });
    printLines = h.printLines;
    axiomCheck = await runner.check(trimmed + "\n" + h.text, name, signal);
    compiled = !axiomCheck.timedOut && axiomCheck.exitCode === 0 && !axiomCheck.diagnostics.some((d) => d.severity === "error");
  }
  const ax = parseAxiomsFromDiagnostics(axiomCheck.diagnostics, printLines);
  const { okAxioms } = makeAxiomAllowlist(opts);
  for (const k of validKeys) {
    const a = ax.get(k);
    ok.set(k, compiled && !!a && !a.includes("sorryAx") && okAxioms(a));
  }
  if (!compiled) issues.push("strengthening file did not compile");
  return { ok, issues };
}
