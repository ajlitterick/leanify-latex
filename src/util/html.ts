// Auto-escaping HTML tagged template literal so interpolated values can never inject raw HTML
// unless explicitly wrapped with `raw(...)`.

const HTML_BRAND = Symbol("SafeHtml");

export interface SafeHtml {
  readonly [HTML_BRAND]: true;
  readonly value: string;
}

export type HtmlValue = SafeHtml | string | number | boolean | null | undefined | readonly HtmlValue[];

export function escHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

/** Mark already-trusted HTML/SVG markup so `html` embeds it without double-escaping. */
export function raw(s: string): SafeHtml {
  return { [HTML_BRAND]: true, value: s };
}

function isSafeHtml(v: unknown): v is SafeHtml {
  return typeof v === "object" && v !== null && (v as any)[HTML_BRAND] === true;
}

function renderValue(v: HtmlValue): string {
  if (v === null || v === undefined || v === false) return "";
  if (isSafeHtml(v)) return v.value;
  if (Array.isArray(v)) return v.map(renderValue).join("");
  return escHtml(String(v));
}

export function html(strings: TemplateStringsArray, ...values: HtmlValue[]): SafeHtml {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += renderValue(values[i]) + strings[i + 1];
  return raw(out);
}

export function joinHtml(items: readonly HtmlValue[], sep = ""): SafeHtml {
  return raw(items.map(renderValue).join(sep));
}
