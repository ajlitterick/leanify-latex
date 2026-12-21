// Parse `lean` command-line output: "path:line:col: severity: message" where the message
// may continue on following lines until the next header. Lines are 1-based, columns 0-based.

export type Severity = "error" | "warning" | "info";

export interface LeanDiagnostic {
  line: number;
  col: number;
  endLine?: number;
  endCol?: number;
  severity: Severity;
  message: string;
}

const HEADER = /^(.*?\.lean):(\d+):(\d+)(?:-(\d+):(\d+))?: (error|warning|info|information)(?:\([^)]*\))?: ?(.*)$/;

/**
 * Parse Lean's output. Handles `lean --json` (one JSON message per line, the reliable format:
 * info messages such as #check / #print axioms output carry positions) and falls back to the
 * plain text format for any non-JSON lines.
 */
export function parseLeanOutput(out: string, fileHint?: string): { diagnostics: LeanDiagnostic[]; other: string[] } {
  const diagnostics: LeanDiagnostic[] = [];
  const other: string[] = [];
  let cur: LeanDiagnostic | undefined;
  for (const raw of out.split(/\r?\n/)) {
    if (raw.startsWith("{") && raw.includes('"severity"')) {
      try {
        const j = JSON.parse(raw);
        cur = undefined;
        diagnostics.push({
          line: j.pos?.line ?? 0, col: j.pos?.column ?? 0, endLine: j.endPos?.line, endCol: j.endPos?.column,
          severity: j.severity === "information" ? "info" : j.severity,
          message: String(j.data ?? ""),
        });
        continue;
      } catch { /* fall through to text */ }
    }
    const m = HEADER.exec(raw);
    if (m && (!fileHint || m[1].endsWith(fileHint) || fileHint.endsWith(m[1]))) {
      cur = {
        line: +m[2], col: +m[3],
        endLine: m[4] ? +m[4] : undefined, endCol: m[5] ? +m[5] : undefined,
        severity: m[6] === "information" ? "info" : (m[6] as Severity),
        message: m[7],
      };
      diagnostics.push(cur);
    } else if (cur) {
      cur.message += "\n" + raw;
    } else if (raw.trim()) {
      other.push(raw);
    }
  }
  for (const d of diagnostics) d.message = d.message.replace(/\s+$/, "");
  return { diagnostics, other };
}

/** Extract `'name' depends on axioms: [a, b]` / `'name' does not depend on any axioms` (whole lines only).
 *  Lean wraps a long axiom list over several lines (`[propext,\n Classical.choice,\n ...]`), so a line that opens
 *  such a list without closing it is joined with the following lines up to the closing `]`. */
export function parseAxioms(out: string): Map<string, string[]> {
  const res = new Map<string, string[]>();
  const lines = out.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (/^'[^']+' depends on axioms: \[[^\]]*$/.test(line)) {
      let j = i + 1;
      while (j < lines.length && j - i <= 500 && !line.includes("]")) line += " " + lines[j++].trim();
      if (/\]$/.test(line)) i = j - 1;
      else line = lines[i].trim();
    }
    const m = /^'([^']+)' depends on axioms: \[([^\]]*)\]$/.exec(line);
    if (m) {
      const list = m[2].split(",").map((s) => s.trim()).filter(Boolean);
      const prev = res.get(m[1]);
      res.set(m[1], prev ? [...new Set([...prev, ...list])] : list);
      continue;
    }
    const m2 = /^'([^']+)' does not depend on any axioms$/.exec(line);
    if (m2 && !res.has(m2[1])) res.set(m2[1], []);
  }
  return res;
}

/** Extract axioms only from Lean `info` diagnostics on the expected `#print axioms` lines. */
export function parseAxiomsFromDiagnostics(ds: LeanDiagnostic[], allowedLines?: Set<number>): Map<string, string[]> {
  const msgs = ds
    .filter((d) => d.severity === "info" && (!allowedLines || allowedLines.has(d.line)))
    .map((d) => d.message)
    .join("\n");
  return parseAxioms(msgs);
}

export function formatDiagnostics(ds: LeanDiagnostic[], max = 30): string {
  const shown = ds.slice(0, max).map((d) => `${d.line}:${d.col}: ${d.severity}: ${d.message}`);
  if (ds.length > max) shown.push(`... (${ds.length - max} more)`);
  return shown.join("\n");
}

/** A note for the model when the file it sends is very long. Writing a long file again each turn is what ate the
 *  time limit in a run that formalised a cited theorem from scratch (2400 lines); say so before it gets there. */
export function largeFileNote(code: string, maxLines = 400): string {
  const lines = code.replace(/\n$/, "").split("\n").length;
  if (lines <= maxLines) return "";
  return `\nNote: this file is ${lines} lines (${Math.round(code.length / 1024)} KB). Writing a file this long takes minutes every turn. ` +
    `If much of it proves something the paper only cites, replace that by a \`have ... := by sorry\` and report it as cited_literature; ` +
    `if it is finished work, check the remaining piece on its own with the finished lemmas as \`sorry\` stubs. ` +
    `Remember the time limit: submit a partial result rather than none.`;
}

/** Clip one message to `maxChars`, cutting on a line boundary where possible. Lean's "unsolved goals" and
 *  "type mismatch" messages print the whole local context (often 2-4 KB each), which is the part to drop. */
export function clipMessage(msg: string, maxChars: number): string {
  if (msg.length <= maxChars) return msg;
  const cut = msg.slice(0, maxChars);
  const nl = cut.lastIndexOf("\n");
  const keep = nl > maxChars / 2 ? cut.slice(0, nl) : cut;
  return `${keep}\n  [... ${msg.length - keep.length} more characters of this message omitted]`;
}

/**
 * Like `formatDiagnostics`, but bounded in total size. Some agent hosts (Antigravity, for one) replace any tool
 * result over a few KB by a "truncated, see output.txt" stub that the sandboxed agent cannot open, so a checker
 * that returns 50 errors with goal states loses the errors altogether. Here errors come first, then info, then
 * warnings; each message is clipped to `perMessage` characters; and the whole text stays within `maxChars`.
 * Whatever is dropped is counted, and the output stays in source order.
 */
export function formatDiagnosticsBudget(
  ds: LeanDiagnostic[],
  opts: { maxChars?: number; perMessage?: number; maxCount?: number } = {},
): string {
  const maxChars = opts.maxChars ?? 5000;
  const perMessage = opts.perMessage ?? 600;
  const maxCount = opts.maxCount ?? 40;
  const rank: Record<Severity, number> = { error: 0, info: 1, warning: 2 };
  const order = ds.map((d, i) => ({ d, i })).sort((a, b) => rank[a.d.severity] - rank[b.d.severity] || a.i - b.i);
  const keep: { d: LeanDiagnostic; i: number; text: string }[] = [];
  let used = 0;
  for (const { d, i } of order) {
    if (keep.length >= maxCount) break;
    const text = `${d.line}:${d.col}: ${d.severity}: ${clipMessage(d.message, perMessage)}`;
    // Leave room for the trailer; always show at least the first diagnostic, however long.
    if (keep.length > 0 && used + text.length + 1 > maxChars - 200) break;
    keep.push({ d, i, text });
    used += text.length + 1;
  }
  keep.sort((a, b) => a.i - b.i);
  const out = keep.map((k) => k.text);
  const hidden = ds.filter((_, i) => !keep.some((k) => k.i === i));
  if (hidden.length) {
    const n = (s: Severity) => hidden.filter((d) => d.severity === s).length;
    const parts = (["error", "warning", "info"] as Severity[]).filter((s) => n(s)).map((s) => `${n(s)} ${s}${n(s) === 1 ? "" : "s"}`);
    out.push(`... (${hidden.length} more not shown: ${parts.join(", ")}. Errors are listed first; fix the earliest ones and re-check, since later errors often cascade from them.)`);
  }
  return out.join("\n");
}
