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
