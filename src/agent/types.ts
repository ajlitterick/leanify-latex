import { Verdict } from "../lean/verify";

export type ProblemKind =
  | "false_statement" | "false_step" | "gap" | "unjustified_step" | "missing_mathlib"
  | "cited_literature" | "computation" | "ambiguous_statement" | "other";

/** What the model hands over through the `submit` tool. */
export interface Submission {
  verdict: Verdict;
  lean_code: string;
  back_translation: string;                // the Lean statement, read back into plain mathematical English
  formalisation_notes?: string;            // interpretive choices made (e.g. "ring" = commutative ring with 1)
  hypotheses?: { lean_name: string; tex: string; tex_line?: number }[];
  first_problem?: { tex_line: number; lean_line?: number; kind: ProblemKind; explanation: string };
  suspected_unused?: string[];             // lean_names the model thinks are unnecessary
  strengthenings?: { description: string; lean_name?: string }[];
  summary: string;                         // one or two sentences for the status line
}

export interface Strengthening { description: string; lean_name?: string; verified: boolean }

/** Final, verified outcome of one check, as shown in the UI and stored in the cache. */
export interface LeanifyResult {
  version: 2;
  texFile: string;
  env: {
    id: string; kind: string; displayName: string; label?: string;
    beginLine: number; endLine: number; proofBeginLine?: number; proofEndLine?: number;
  };
  /** Other results of the paper the Lean proof relied on (as Leanify.Context axioms). */
  deps: { id: string; axiom: string; texRef?: string; statementHash: string }[];
  verdict: Verdict;
  claimedVerdict: Verdict;
  summary: string;
  backTranslation: string;
  formalisationNotes?: string;
  leanCode: string;
  leanStatement: string;                   // the declaration header of leanify_main (for side-by-side display)
  leanDefinitions: string;                 // defs/structures the statement depends on (part of its meaning)
  contextUsed: { axiom: string; texRef?: string; leanStatement?: string }[];
  axioms: string[];
  issues: string[];                        // from independent verification
  firstProblem?: Submission["first_problem"];
  hypotheses: { lean_name: string; tex: string; tex_line?: number }[];
  unusedHypotheses: string[];              // confirmed by recompiling without them
  suspectedUnused: string[];               // model's suggestions, not confirmed
  strengthenings: Strengthening[];
  exploreCode?: string;                    // Lean file with the leanify_strong_<k> theorems
  leanVersion: string;
  runner: string;
  seconds: number;
  agent?: string;                          // provider / model that produced it
  tokens?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  costUsd?: number;
  costIsEstimate?: boolean;
  jobDir: string;
  fromCache?: boolean;
  /** Timestamp of the earlier certificate offered to the model as a head start, if one was. */
  headStartFrom?: string;
  /** Whether that head start was a certificate or the best earlier partial attempt. */
  headStartKind?: "certificate" | "partial";
  /** When the statement used was frozen by the author (`leanify freeze`), the time it was frozen. */
  frozenStatement?: string;
  /** Hash of the results offered as context; an inconclusive verdict is redone when they change. */
  contextHash?: string;
  /** Hash of the author's notes and in-line definitions; any verdict is out of date when they change. */
  meaningHash?: string;
  /** Library modules the model was allowed to import (`leanify.library.imports`). */
  libraryImports?: string[];
  /** The `% leanify:` notes sent with the check. */
  authorNotes?: { line: number; text: string }[];
  probed?: boolean;                        // the unused-hypothesis probe has run
  explored?: boolean;                      // the strengthening pass has run
  /** Set on cache hits whose dependencies changed since the check. */
  staleReasons?: string[];
  timestamp: string;
}

/** Job description shared between the pipeline and the MCP server (written to job.json). */
export interface JobFile {
  id: string;
  mode: "main" | "explore";
  runner: import("../config").RunnerConfig;
  contextAxioms: { name: string; texRef: string }[];
  /** Modules of the author's own Lean library that submissions may import (besides Mathlib). */
  libraryImports?: string[];
  /** True when the job directory holds a library index (`library-index.json`): the `library_search` tool is offered. */
  librarySearch?: boolean;
  /** A statement the author froze (`leanify freeze`): a submission must use it verbatim. */
  frozen?: { leanStatement: string; leanDefinitions: string[] };
  maxRejections: number;
}
