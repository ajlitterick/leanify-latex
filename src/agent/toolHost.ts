// The two tools the model gets, independent of how it is reached (MCP for the agent CLIs,
// in-process for the API providers). All verification happens here, so every backend gets the
// same trust boundary.

import * as fs from "fs";
import * as path from "path";
import { LeanRunner } from "../lean/runner";
import { formatDiagnostics } from "../lean/diagnostics";
import { LEAN_IDENT, staticCheck, verifyCode, verifyStrengthenings, Verdict } from "../lean/verify";
import { JobFile, Submission } from "./types";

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
  /** True once a submission has been accepted: the agent loop can stop. */
  done = false;

  constructor(
    private jobDir: string, private job: JobFile, private runner: LeanRunner,
    private log: (s: string) => void = () => {}, private signal?: AbortSignal,
  ) {}

  async call(name: string, input: unknown): Promise<ToolOutcome> {
    const bad = validateInput(name, input);
    if (bad) return { text: `Invalid input for ${name}: ${bad}. ${JSON.stringify({ INVALID_INPUT: JSON.stringify(input)?.slice(0, 2000) })}`, isError: true };
    const o = input as Record<string, unknown>;
    try {
      if (name === "lean_check") return await this.leanCheck(o.code as string);
      return await this.submitSerialized(o as unknown as Submission);
    } catch (e: any) {
      this.log(`tool ${name} failed: ${e?.stack ?? e}`);
      return { text: `internal error: ${e?.message ?? e}`, isError: true };
    }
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
    return { text: `${head} [${r.seconds.toFixed(1)}s]\n${formatDiagnostics(r.diagnostics, 40)}${other}${warn}`, isError: false };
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
    const out = await verifyCode(this.runner, code, `${this.job.id}_final_${subNum}`, claimed, this.signal, { allowedContext, allowedImports });
    this.log(`submit: claimed ${claimed}, Lean says ${out.verdict}; issues: ${out.issues.join(" | ")}`);
    const mismatch = out.verdict === "rejected" ||
      ((claimed === "certified" || claimed === "refuted") && out.verdict !== claimed);
    if (mismatch && this.rejections < this.job.maxRejections) {
      this.rejections++;
      return {
        text: `REFUSED (attempt ${this.rejections}/${this.job.maxRejections}). Independent verification says: ${out.verdict}.\n` +
          `${out.issues.join("\n")}\n${formatDiagnostics(out.check.diagnostics, 20)}\n` +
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
