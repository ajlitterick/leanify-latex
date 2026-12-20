import { ToolHost } from "../toolHost";

export interface AgentRun {
  ok: boolean;
  finalText: string;
  error?: string;
  authFailed?: boolean;
  turns?: number;
  costUsd?: number;          // exact (Claude Code CLI) or estimated (API, known models)
  costIsEstimate?: boolean;
  tokens?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
}

/** What every in-process (API) backend needs. */
export interface LoopOptions {
  systemPrompt: string;
  task: string;
  host: ToolHost;
  log: (s: string) => void;
  signal?: AbortSignal;
  maxTurns: number;
  timeoutMinutes: number;
}

export const NUDGE =
  "You have not called `submit` yet, and the task only ends when you do. " +
  "Call `submit` now with your best *honest* verdict (a partial verdict with first_problem is fine).";
export const MAX_NUDGES = 2;

export const short = (s: string, n = 300) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n) + "..." : t; };

/** An AbortController that fires on the caller's signal or after the time limit. */
export function runController(signal: AbortSignal | undefined, timeoutMinutes: number, log: (s: string) => void) {
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; log("time limit reached, stopping the model"); ac.abort(); }, timeoutMinutes * 60000);
  const onAbort = () => ac.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ac.signal,
    get timedOut() { return timedOut; },
    dispose() { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); },
  };
}

/** Describe a tool call compactly for the progress log. */
export function describeCall(name: string, input: any): string {
  if (name === "lean_check") return `-> lean_check (${String(input?.code ?? "").split("\n").length} lines)`;
  if (name === "submit") return `-> submit (${input?.verdict ?? "?"})`;
  if (name === "library_search") return `-> library_search (${String(input?.query ?? "")})`;
  return `-> ${name}`;
}
