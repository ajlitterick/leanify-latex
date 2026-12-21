// The two tools the model gets, independent of how it is reached (MCP for the agent CLIs,
// in-process for the API providers). All verification happens here, so every backend gets the
// same trust boundary.

import * as fs from "fs";
import * as path from "path";
import { LeanRunner } from "../lean/runner";
import { formatDiagnosticsBudget, largeFileNote } from "../lean/diagnostics";
import { LEAN_IDENT, staticCheck, verifyCode, verifyStrengthenings, Verdict } from "../lean/verify";
import { JobFile, Submission } from "./types";
import { frozenMismatch } from "../frozen";
import { INDEX_FILE, LibraryIndex, MAX_SEARCH_LIMIT, formatHits, readLibraryIndex, searchIndex } from "../lean/librarySearch";

export const VERDICTS = ["certified", "refuted", "step_failed", "statement_only", "unformalisable"] as const;
const PROBLEM_KINDS = ["false_statement", "false_step", "gap", "unjustified_step", "missing_mathlib", "cited_literature", "computation", "ambiguous_statement", "other"];

/** Provider-neutral tool description (JSON Schema input). */
export interface ToolSpec { name: string; description: string; inputSchema: Record<string, unknown> }

export interface ToolOutcome { text: string; isError: boolean }

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: "lean_check",
    description:
      "Compile a complete Lean 4 file (it must start with `import Mathlib`, plus any library imports the task allows) in a project with Mathlib, " +
      "and return Lean's errors, warnings and info messages (including output of #check, #print axioms, exact?, etc.). " +
      "Line numbers refer to the file you sent. Use this as often as needed.",
    inputSchema: {
      type: "object",
      properties: { code: { type: "string", description: "The full Lean file." } },
      required: ["code"],
    },
  },
  {
    name: "submit",
    description:
      "Submit the final result. The Lean code is recompiled and checked independently; if it is " +
      "inconsistent with the claimed verdict the submission is refused with an explanation, and you " +
      "should fix and resubmit. Call this exactly once at the end (or again after a refusal).",
    inputSchema: {
      type: "object",
      properties: {
        verdict: { type: "string", enum: [...VERDICTS] },
        lean_code: { type: "string", description: "Full Lean file containing `theorem leanify_main` (and `theorem leanify_counterexample` if refuted)." },
        back_translation: { type: "string", description: "The Lean statement of leanify_main read back into plain mathematical English, as literally as possible." },
        formalisation_notes: { type: "string", description: "Interpretive choices and anything a mathematician should double-check about the formal statement." },
        hypotheses: {
          type: "array",
          items: {
            type: "object",
            properties: { lean_name: { type: "string" }, tex: { type: "string" }, tex_line: { type: "integer" } },
            required: ["lean_name", "tex"],
          },
          description: "Each assumption binder of leanify_main, with the LaTeX it formalises.",
        },
        first_problem: {
          type: "object",
          properties: {
            tex_line: { type: "integer" },
            lean_line: { type: "integer" },
            kind: { type: "string", enum: PROBLEM_KINDS },
            explanation: { type: "string" },
          },
          required: ["tex_line", "kind", "explanation"],
        },
        suspected_unused: { type: "array", items: { type: "string" } },
        strengthenings: {
          type: "array",
          items: {
            type: "object",
            properties: { description: { type: "string" }, lean_name: { type: "string" } },
            required: ["description"],
          },
        },
        summary: { type: "string", description: "One or two sentences for the user." },
      },
      required: ["verdict", "lean_code", "back_translation", "summary"],
    },
  },
];

/** Offered only when the job has a library index (see `leanify.library.sourceDirs`). */
export const LIBRARY_SEARCH_SPEC: ToolSpec = {
  name: "library_search",
  description:
    "Search the author's Lean library (the modules you may import besides Mathlib) for declarations whose name, signature, " +
    "docstring or module contains the words of the query, case-insensitively, e.g. \"good char\", \"conjugate maximal torus\", " +
    "\"Bruhat\", \"centralizerPtsIdeal\". Declarations matching every word come first, then those matching most of them " +
    "(marked with the words they lack). Returns fully qualified names with their source signatures and docstrings; module " +
    "docstrings are included as `module` entries. Short queries of 1-3 distinctive words work best. The library summary in the task is only a " +
    "selection: search before concluding the library lacks something. Confirm a hit with `#check @Name` in `lean_check`.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Words to look for (parts of names are fine: \"Levi conj\" finds isLeviIdeal_conj...); hits with every word rank first." },
      module: { type: "string", description: "Optional: only search this module and its submodules." },
      limit: { type: "integer", description: `Optional: number of results (default 15, at most ${MAX_SEARCH_LIMIT}).` },
    },
    required: ["query"],
  },
};

/** The tools offered for a job: always lean_check and submit, plus library_search when the job has an index. */
export function toolSpecs(job?: Pick<JobFile, "librarySearch">): ToolSpec[] {
  return job?.librarySearch ? [TOOL_SPECS[0], LIBRARY_SEARCH_SPEC, TOOL_SPECS[1]] : TOOL_SPECS;
}

/** The tool names offered for a job (for the agent CLIs' allow lists). */
export const toolNames = (job?: Pick<JobFile, "librarySearch">) => toolSpecs(job).map((t) => t.name);

/**
 * Validate a tool input against the minimal shape we rely on. Inputs come from the model and
 * (with eager streaming or OpenAI-compatible servers) are not validated by the provider.
 */
export function validateInput(name: string, input: unknown): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "input must be a JSON object";
  const o = input as Record<string, unknown>;
  const str = (k: string, required = true) =>
    o[k] === undefined ? (required ? `missing "${k}"` : undefined) : typeof o[k] === "string" ? undefined : `"${k}" must be a string`;
  if (name === "lean_check") return str("code");
  if (name === "library_search") {
    const errs = [str("query"), str("module", false)].filter(Boolean);
    if (o.limit !== undefined && (typeof o.limit !== "number" || !Number.isInteger(o.limit) || o.limit < 1)) errs.push(`"limit" must be a positive integer`);
    return errs.length ? errs.join("; ") : undefined;
  }
  if (name === "submit") {
    const errs = [str("verdict"), str("lean_code"), str("back_translation"), str("summary"), str("formalisation_notes", false)].filter(Boolean);
    if (!errs.length && !(VERDICTS as readonly string[]).includes(o.verdict as string)) errs.push(`"verdict" must be one of ${VERDICTS.join(", ")}`);
    for (const k of ["hypotheses", "suspected_unused", "strengthenings"]) if (o[k] !== undefined && !Array.isArray(o[k])) errs.push(`"${k}" must be an array`);
    if (Array.isArray(o.hypotheses)) {
      for (const h of o.hypotheses) {
        if (!h || typeof h !== "object" || Array.isArray(h) || typeof (h as any).lean_name !== "string" || typeof (h as any).tex !== "string" ||
          ((h as any).tex_line !== undefined && (typeof (h as any).tex_line !== "number" || !Number.isInteger((h as any).tex_line)))) {
          errs.push(`"hypotheses" items need string lean_name, string tex, and optional integer tex_line`);
          break;
        }
      }
    }
    if (Array.isArray(o.suspected_unused) && !o.suspected_unused.every((x) => typeof x === "string"))
      errs.push(`"suspected_unused" items must be strings`);
    if (Array.isArray(o.strengthenings)) {
      for (const s of o.strengthenings) {
        if (!s || typeof s !== "object" || Array.isArray(s) || typeof (s as any).description !== "string" ||
          ((s as any).lean_name !== undefined && (typeof (s as any).lean_name !== "string" || !LEAN_IDENT.test((s as any).lean_name)))) {
          errs.push(`"strengthenings" items need string description and optional valid Lean identifier lean_name`);
          break;
        }
      }
    }
    const fp = o.first_problem as Record<string, unknown> | undefined;
    if (fp !== undefined && (typeof fp !== "object" || !fp || Array.isArray(fp) ||
      typeof fp.tex_line !== "number" || !Number.isInteger(fp.tex_line) ||
      (fp.lean_line !== undefined && (typeof fp.lean_line !== "number" || !Number.isInteger(fp.lean_line))) ||
      typeof fp.kind !== "string" || !PROBLEM_KINDS.includes(fp.kind) ||
      typeof fp.explanation !== "string"))
      errs.push(`"first_problem" needs integer tex_line, valid kind and string explanation`);
    return errs.length ? errs.join("; ") : undefined;
  }
  return `unknown tool ${name}`;
}

export class ToolHost {
  private attempt = 0;
  private submitCount = 0;
  private rejections = 0;
  private submitLock: Promise<void> = Promise.resolve();
  private index?: LibraryIndex | null;
  /** True once a submission has been accepted: the agent loop can stop. */
  done = false;

  constructor(
    private jobDir: string, private job: JobFile, private runner: LeanRunner,
    private log: (s: string) => void = () => {}, private signal?: AbortSignal,
  ) {}

  /** The tools this host serves for its job. */
  get specs(): ToolSpec[] { return toolSpecs(this.job); }

  async call(name: string, input: unknown): Promise<ToolOutcome> {
    if (name === "library_search" && !this.job.librarySearch) return { text: "unknown tool library_search: no library index is configured for this check", isError: true };
    const bad = validateInput(name, input);
    if (bad) return { text: `Invalid input for ${name}: ${bad}. ${JSON.stringify({ INVALID_INPUT: JSON.stringify(input)?.slice(0, 2000) })}`, isError: true };
    const o = input as Record<string, unknown>;
    try {
      if (name === "lean_check") return await this.leanCheck(o.code as string);
      if (name === "library_search") return this.librarySearch(o.query as string, o.module as string | undefined, o.limit as number | undefined);
      return await this.submitSerialized(o as unknown as Submission);
    } catch (e: any) {
      this.log(`tool ${name} failed: ${e?.stack ?? e}`);
      return { text: `internal error: ${e?.message ?? e}`, isError: true };
    }
  }

  private librarySearch(query: string, module?: string, limit?: number): ToolOutcome {
    if (this.index === undefined) this.index = readLibraryIndex(path.join(this.jobDir, INDEX_FILE)) ?? null;
    if (!this.index) return { text: `The library index (${INDEX_FILE}) is missing from the job directory.`, isError: true };
    const r = searchIndex(this.index, query, { module, limit });
    this.log(`library_search "${query}"${module ? ` in ${module}` : ""}: ${r.complete} complete, ${r.total} matches`);
    // Every query is recorded: queries that find nothing point at gaps in the library (or in the index).
    try {
      fs.appendFileSync(path.join(this.jobDir, "searches.jsonl"),
        JSON.stringify({ query, module, words: r.words, complete: r.complete, total: r.total, top: r.hits.slice(0, 3).map((h) => h.entry.name) }) + "\n", "utf8");
    } catch { /* not essential */ }
    return { text: formatHits(query, r), isError: false };
  }

  private submitSerialized(s: Submission): Promise<ToolOutcome> {
    const run = this.submitLock.then(() => this.submit(s));
    this.submitLock = run.then(() => undefined, () => undefined);
    return run;
  }

  private async leanCheck(code: string): Promise<ToolOutcome> {
    const n = ++this.attempt;
    fs.mkdirSync(path.join(this.jobDir, "attempts"), { recursive: true });
    fs.writeFileSync(path.join(this.jobDir, "attempts", `${String(n).padStart(3, "0")}.lean`), code, "utf8");
    const r = await this.runner.check(code, `${this.job.id}_a${n}`, this.signal);
    this.log(`lean_check #${n}: exit ${r.exitCode} in ${r.seconds.toFixed(1)}s, ${r.diagnostics.length} messages`);
    const errs = r.diagnostics.filter((d) => d.severity === "error");
    const sorries = r.diagnostics.filter((d) => /declaration uses .sorry./.test(d.message)).length;
    const head = r.timedOut ? "TIMEOUT" : r.exitCode === 0
      ? (sorries ? `OK but ${sorries} declaration(s) use sorry` : "OK (no errors)")
      : `FAILED: ${errs.length} error(s)`;
    const statics = staticCheck(code, { allowedImports: this.job.libraryImports }).filter((s) => !/no `theorem/.test(s.message));
    const warn = statics.length ? `\nNote - these will be rejected at submit:\n${statics.map((s) => `  line ${s.line}: ${s.message}`).join("\n")}` : "";
    const other = r.diagnostics.length === 0 && r.exitCode !== 0 ? `\n${r.output.slice(0, 2000)}` : "";
    return { text: `${head} [${r.seconds.toFixed(1)}s]\n${formatDiagnosticsBudget(r.diagnostics)}${other}${warn.slice(0, 1000)}${largeFileNote(code)}`, isError: false };
  }

  private async submit(s: Submission): Promise<ToolOutcome> {
    if (this.done) return { text: "A submission has already been accepted. Stop now.", isError: false };
    const code = s.lean_code;
    const subNum = ++this.submitCount;
    const allowedContext = this.job.contextAxioms.map((a) => a.name);
    const allowedImports = this.job.libraryImports;
    if (this.job.mode === "explore") {
      const keys = (s.strengthenings ?? []).map((x) => x.lean_name).filter((k): k is string => !!k);
      const v = await verifyStrengthenings(this.runner, code, `${this.job.id}_explore_${subNum}`, keys, this.signal, { allowedContext, allowedImports });
      fs.writeFileSync(path.join(this.jobDir, "result.json"),
        JSON.stringify({ submission: s, strengtheningOk: Object.fromEntries(v.ok) }, null, 2), "utf8");
      const failed = keys.filter((k) => !v.ok.get(k));
      this.log(`submit (explore): ${keys.length} strengthenings, failed: ${failed.join(", ") || "none"}`);
      this.done = true;
      return { text: `Recorded. Verified: ${keys.filter((k) => v.ok.get(k)).join(", ") || "none"}. ` +
        `Not verified (shown as untested): ${failed.join(", ") || "none"}. ${v.issues.join("; ")} You are done.`, isError: false };
    }

    const claimed = s.verdict as Verdict;
    // A frozen statement is checked first (no compile needed): a run must not quietly change it.
    const frozenProblems = this.job.frozen ? frozenMismatch(code, this.job.frozen) : [];
    if (frozenProblems.length) {
      this.log(`submit: departs from the frozen statement: ${frozenProblems.join(" | ")}`);
      if (this.rejections < this.job.maxRejections) {
        this.rejections++;
        return {
          text: `REFUSED (attempt ${this.rejections}/${this.job.maxRejections}). The author froze the statement of this result, ` +
            `and your file departs from it:\n${frozenProblems.map((p) => `- ${p}`).join("\n")}\n` +
            `Use the frozen \`leanify_main\` header and definitions from the task verbatim (comments and layout may differ). ` +
            `If the frozen statement cannot be proved, keep it and submit an honest partial verdict with first_problem.`,
          isError: true,
        };
      }
    }
    const out = await verifyCode(this.runner, code, `${this.job.id}_final_${subNum}`, claimed, this.signal, { allowedContext, allowedImports });
    if (frozenProblems.length) {
      // Still departing after every refusal: whatever Lean says, it is not a check of the accepted statement.
      out.issues.push(`The submission does not use the frozen statement: ${frozenProblems.join("; ")}`);
      out.verdict = "rejected";
    }
    this.log(`submit: claimed ${claimed}, Lean says ${out.verdict}; issues: ${out.issues.join(" | ")}`);
    const mismatch = out.verdict === "rejected" ||
      ((claimed === "certified" || claimed === "refuted") && out.verdict !== claimed);
    if (mismatch && this.rejections < this.job.maxRejections) {
      this.rejections++;
      return {
        text: `REFUSED (attempt ${this.rejections}/${this.job.maxRejections}). Independent verification says: ${out.verdict}.\n` +
          `${out.issues.join("\n")}\n${formatDiagnosticsBudget(out.check.diagnostics, { maxCount: 20 })}\n` +
          `Fix the Lean code, or submit an honest partial verdict (step_failed / statement_only) with first_problem.`,
        isError: true,
      };
    }
    fs.writeFileSync(path.join(this.jobDir, "submission.json"), JSON.stringify(s, null, 2), "utf8");
    fs.writeFileSync(path.join(this.jobDir, "verification.json"), JSON.stringify({
      verdict: out.verdict, compiled: out.compiled, usesSorry: out.usesSorry, axioms: out.axioms,
      contextUsed: out.contextUsed, issues: out.issues, diagnostics: out.check.diagnostics, seconds: out.check.seconds,
    }, null, 2), "utf8");
    this.done = true;
    return { text: `Accepted. Verified verdict: ${out.verdict}.` + (out.verdict !== claimed ? ` (you claimed ${claimed})` : "") + " You are done; stop now.", isError: false };
  }
}
