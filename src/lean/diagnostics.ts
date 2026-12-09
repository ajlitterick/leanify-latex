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

/** Extract `'name' depends on axioms: [a, b]` / `'name' does not depend on any axioms`. */
export function parseAxioms(out: string): Map<string, string[]> {
  const res = new Map<string, string[]>();
  const re = /'([^']+)' depends on axioms: \[([^\]]*)\]/g;
  for (let m; (m = re.exec(out)); ) res.set(m[1], m[2].split(",").map((s) => s.trim()).filter(Boolean));
  const re2 = /'([^']+)' does not depend on any axioms/g;
  for (let m; (m = re2.exec(out)); ) res.set(m[1], []);
  return res;
}

export function formatDiagnostics(ds: LeanDiagnostic[], max = 30): string {
  const shown = ds.slice(0, max).map((d) => `${d.line}:${d.col}: ${d.severity}: ${d.message}`);
  if (ds.length > max) shown.push(`... (${ds.length - max} more)`);
  return shown.join("\n");
}
