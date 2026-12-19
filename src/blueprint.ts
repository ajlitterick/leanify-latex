// The paper's dependency graph with the Lean status of every result (a "blueprint"), built from the
// LaTeX and the result cache; nothing is run. Rendered as SVG in a webview or a standalone HTML file.

import { TexDocument, TexEnv, envDisplayName } from "./tex/parse";
import { directDeps, dependencyOrder } from "./tex/deps";
import { CacheLookup, lookup, meaningHash, remap } from "./cache";
import { LeanifyResult } from "./agent/types";
import { html, joinHtml, raw } from "./util/html";

export type NodeStatus =
  | "fully_certified"   // certified, and so is everything it relies on
  | "certified"         // certified, assuming results that are not (yet) fully certified
  | "stale"             // a cached result whose dependencies changed
  | "problem"           // step failed / statement only: a gap or error in the written argument (or no reason given)
  | "literature"        // the proof stops at a step resting on a result cited from the literature
  | "computation"       // the proof stops at a step resting on a machine computation
  | "beyond_library"    // the maths is fine but needs material Mathlib and the author's library lack
  | "false"             // counterexample verified
  | "failed"            // could not formalise / rejected
  | "disputed"          // the author disputes the verdict (% leanify-disputed:); never certified
  | "unchecked"
  | "definition";

export interface BpNode {
  id: string;
  name: string;              // "Lemma (Key estimate) [lem:key]"
  short: string;             // "Lemma lem:key" / "Theorem 'Main'" / "Lemma L42"
  kind: string;
  role: "result" | "definition";
  line: number;
  proofLine?: number;
  proofDeferred: boolean;
  statement: string;
  status: NodeStatus;
  detail: string;            // one-line explanation of the status
  result?: LeanifyResult;
  missing: string[];         // ids of dependencies that stop it being fully certified
}

export interface BpEdge { from: string; to: string; cited: boolean; lean: boolean; statement: boolean }

export interface Blueprint { file: string; nodes: BpNode[]; edges: BpEdge[]; counts: Record<NodeStatus, number> }

const STATUS_TEXT: Record<NodeStatus, string> = {
  fully_certified: "fully certified", certified: "certified, assuming unchecked results", stale: "out of date",
  problem: "problem found", literature: "resting on cited literature", computation: "resting on a computer calculation",
  beyond_library: "beyond Mathlib and the library",
  false: "statement is false", failed: "could not formalise", disputed: "disputed by the author", unchecked: "not checked", definition: "definition",
};
export const statusText = (s: NodeStatus) => STATUS_TEXT[s];
/** Fits inside a graph node (with " · proof later"). */
const SHORT_STATUS: Record<NodeStatus, string> = {
  fully_certified: "fully certified", certified: "certified, assumes others", stale: "out of date",
  problem: "problem found", literature: "needs cited results", computation: "needs a computation",
  beyond_library: "beyond Mathlib", false: "false", failed: "not formalised", disputed: "disputed by you", unchecked: "not checked", definition: "definition",
};

/** Display order of the statuses (summaries, legends, the CLI table). */
export const STATUS_ORDER: NodeStatus[] = ["fully_certified", "certified", "stale", "problem", "literature", "computation", "beyond_library", "false", "failed", "disputed", "unchecked"];

/** Why a proof stopped, from the kind of its first problem: an outside dependency rather than a gap in the argument? */
function externalStatus(r: LeanifyResult): "literature" | "computation" | "beyond_library" | undefined {
  switch (r.firstProblem?.kind) {
    case "cited_literature": return "literature";
    case "computation": return "computation";
    case "missing_mathlib": return "beyond_library";
    default: return undefined;
  }
}
const EXTERNAL_DETAIL = { literature: "rests on cited literature", computation: "rests on a computer calculation", beyond_library: "needs material not in Mathlib or the library" };

function shortName(e: TexEnv): string {
  if (e.label) return `${e.displayKind} ${e.label}`;
  if (e.title) return `${e.displayKind} "${e.title.length > 28 ? e.title.slice(0, 27) + "…" : e.title}"`;
  return `${e.displayKind} L${e.beginLine}`;
}

/** Build the blueprint. `extra` supplies results not in the cache (e.g. this session's inconclusive runs). */
export function buildBlueprint(
  doc: TexDocument, file: string, cacheDir: string,
  extra?: (e: TexEnv) => LeanifyResult | undefined,
): Blueprint {
  const looked = new Map<string, CacheLookup>();
  for (const e of doc.envs) {
    if (e.role !== "result") continue;
    let c = lookup(cacheDir, doc, e);
    const x = extra?.(e);
    if (x && (c.kind === "miss" || Date.parse(x.timestamp) > Date.parse(c.result.timestamp))) {
      const remapped = remap(x, e);
      c = x.meaningHash !== undefined && x.meaningHash !== meaningHash(doc, e)
        ? { kind: "stale", result: remapped, reasons: ["your notes, the notation defined in the text, or a table or equation it cites changed"] }
        : { kind: "hit", result: remapped };
    }
    looked.set(e.id, c);
  }

  const nodes = new Map<string, BpNode>();
  for (const e of doc.envs) {
    const c = looked.get(e.id);
    const r = c && c.kind !== "miss" ? c.result : undefined;
    let status: NodeStatus;
    let detail: string;
    if (e.role === "definition") { status = "definition"; detail = "definition"; }
    else if (!c || c.kind === "miss" || !r) { status = "unchecked"; detail = "not checked yet"; }
    else if (c.kind === "stale") { status = "stale"; detail = `out of date: ${c.reasons.join("; ")}`; }
    else if (r.verdict === "certified") { status = "certified"; detail = "certified"; }
    else if (r.verdict === "refuted") { status = "false"; detail = "statement is false (counterexample checked in Lean)"; }
    else if ((r.verdict === "step_failed" || r.verdict === "statement_only" || r.verdict === "unformalisable") && externalStatus(r)) {
      status = externalStatus(r)!;
      const what = r.verdict === "step_failed" ? "proof stops at a step that" : r.verdict === "statement_only" ? "statement formalised; proof" : "not formalised; it";
      detail = `${what} ${EXTERNAL_DETAIL[status as keyof typeof EXTERNAL_DETAIL]} (line ${r.firstProblem!.tex_line})`;
    } else if (r.verdict === "step_failed" || r.verdict === "statement_only") {
      status = "problem"; detail = r.firstProblem ? `problem at line ${r.firstProblem.tex_line}: ${r.firstProblem.kind.replace(/_/g, " ")}` : "proof not completed";
    } else { status = "failed"; detail = r.verdict === "rejected" ? "rejected by verification" : "could not formalise"; }
    if (r && e.disputed) {
      detail = `you dispute Leanify's verdict (${detail})${e.disputed.text ? `: ${e.disputed.text}` : ""}`;
      status = "disputed";
    }
    nodes.set(e.id, {
      id: e.id, name: envDisplayName(e), short: shortName(e), kind: e.kind, role: e.role, line: e.beginLine,
      proofLine: e.proof?.beginLine, proofDeferred: !!e.proof?.deferred, statement: e.body, status, detail, result: r, missing: [],
    });
  }

  // Edges: citations in the text, and the context results the Lean proof actually used.
  const edgeMap = new Map<string, BpEdge>();
  const edge = (from: string, to: string) => {
    const k = `${from}->${to}`;
    if (!edgeMap.has(k)) edgeMap.set(k, { from, to, cited: false, lean: false, statement: false });
    return edgeMap.get(k)!;
  };
  for (const e of doc.envs) {
    const d = directDeps(doc, e);
    for (const x of d.statement) { const ed = edge(x.id, e.id); ed.cited = true; ed.statement = true; }
    for (const x of d.proof) edge(x.id, e.id).cited = true;
    const n = nodes.get(e.id)!;
    if (n.status === "certified") for (const dep of n.result?.deps ?? []) if (nodes.has(dep.id)) edge(dep.id, e.id).lean = true;
  }

  // Fully certified: certified, and every dependency Lean used is fully certified (cycles never are).
  const state = new Map<string, "visiting" | "yes" | "no">();
  const fully = (id: string): boolean => {
    const s = state.get(id);
    if (s === "visiting") return false;
    if (s) return s === "yes";
    const n = nodes.get(id);
    if (!n || n.status !== "certified") { state.set(id, "no"); return false; }
    state.set(id, "visiting");
    const deps = (n.result?.deps ?? []).map((d) => d.id);
    n.missing = deps.filter((d) => !fully(d));
    const ok = n.missing.length === 0;
    state.set(id, ok ? "yes" : "no");
    return ok;
  };
  for (const n of nodes.values()) {
    if (n.status !== "certified") continue;
    if (fully(n.id)) {
      n.status = "fully_certified";
      n.detail = n.result?.deps.length ? `fully certified (with ${n.result.deps.length} result${n.result.deps.length > 1 ? "s" : ""} it uses)` : "fully certified";
    } else {
      n.detail = `certified, assuming ${n.missing.map((m) => nodes.get(m)?.short ?? m).join(", ")}`;
    }
  }

  const counts = Object.fromEntries(Object.keys(STATUS_TEXT).map((k) => [k, 0])) as Record<NodeStatus, number>;
  for (const n of nodes.values()) counts[n.status]++;
  // Only show definitions that something depends on (or that are labelled), to keep the graph readable.
  const used = new Set([...edgeMap.values()].flatMap((e) => [e.from, e.to]));
  const shown = [...nodes.values()].filter((n) => n.role === "result" || used.has(n.id));
  return { file, nodes: shown, edges: [...edgeMap.values()].filter((e) => nodes.has(e.from) && nodes.has(e.to)), counts };
}

/** Results to check so that `id` can become fully certified, in dependency order. */
export function toCheckFor(bp: Blueprint, doc: TexDocument): BpNode[] {
  const byId = new Map(bp.nodes.map((n) => [n.id, n]));
  return dependencyOrder(doc).map((e) => byId.get(e.id)).filter((n): n is BpNode => !!n && (n.status === "unchecked" || n.status === "stale"));
}

// ---------------------------------------------------------------------------------------------
// Layout: layered (dependencies above the results that use them), barycentre ordering in layers.

export interface Placed { node: BpNode; x: number; y: number; layer: number }
export const NODE_W = 220, NODE_H = 58, GAP_X = 34, GAP_Y = 70;

export function layout(bp: Blueprint): { placed: Placed[]; width: number; height: number } {
  const ids = bp.nodes.map((n) => n.id);
  const preds = new Map<string, string[]>(ids.map((i) => [i, []]));
  for (const e of bp.edges) if (e.from !== e.to) preds.get(e.to)?.push(e.from);
  const layer = new Map<string, number>();
  const visiting = new Set<string>();
  const depth = (id: string): number => {
    if (layer.has(id)) return layer.get(id)!;
    if (visiting.has(id)) return 0; // cycle
    visiting.add(id);
    const d = Math.max(-1, ...preds.get(id)!.map(depth)) + 1;
    visiting.delete(id);
    layer.set(id, d);
    return d;
  };
  ids.forEach(depth);
  const layers: string[][] = [];
  for (const n of bp.nodes) (layers[layer.get(n.id)!] ??= []).push(n.id);
  const line = new Map(bp.nodes.map((n) => [n.id, n.line]));
  layers.forEach((l) => l.sort((a, b) => line.get(a)! - line.get(b)!));
  // a few barycentre sweeps to reduce crossings
  const pos = new Map<string, number>();
  const setPos = () => layers.forEach((l) => l.forEach((id, i) => pos.set(id, i - (l.length - 1) / 2)));
  setPos();
  for (let sweep = 0; sweep < 4; sweep++) {
    for (let k = 1; k < layers.length; k++) {
      const bary = (id: string) => { const p = preds.get(id)!.filter((q) => layer.get(q)! < k); return p.length ? p.reduce((s, q) => s + pos.get(q)!, 0) / p.length : pos.get(id)!; };
      layers[k].sort((a, b) => bary(a) - bary(b) || line.get(a)! - line.get(b)!);
      setPos();
    }
  }
  const widest = Math.max(1, ...layers.map((l) => l.length));
  const width = widest * (NODE_W + GAP_X) + GAP_X;
  const placed: Placed[] = [];
  const byId = new Map(bp.nodes.map((n) => [n.id, n]));
  layers.forEach((l, k) => l.forEach((id, i) => {
    const x = (width - l.length * (NODE_W + GAP_X) + GAP_X) / 2 + i * (NODE_W + GAP_X);
    placed.push({ node: byId.get(id)!, x, y: GAP_Y / 2 + k * (NODE_H + GAP_Y), layer: k });
  }));
  return { placed, width, height: layers.length * (NODE_H + GAP_Y) + GAP_Y / 2 };
}

// ---------------------------------------------------------------------------------------------
// Rendering

/** Fill / border / symbol per status. Status is never shown by colour alone. */
export const STYLE: Record<NodeStatus, { fill: string; stroke: string; sym: string; dash?: string }> = {
  fully_certified: { fill: "#cfe8d1", stroke: "#2e7d32", sym: "✔" },
  certified: { fill: "#eef6ee", stroke: "#5a9a5e", sym: "◐", dash: "5 3" },
  stale: { fill: "#fff4cc", stroke: "#b58900", sym: "↻" },
  problem: { fill: "#ffe3c4", stroke: "#d46a00", sym: "!" },
  literature: { fill: "#dcebf7", stroke: "#2f6f9f", sym: "§", dash: "2 2" },
  computation: { fill: "#e0f2f1", stroke: "#00796b", sym: "⚙", dash: "2 2" },
  beyond_library: { fill: "#f3efe0", stroke: "#8a7a3a", sym: "+", dash: "2 2" },
  false: { fill: "#fbd5d5", stroke: "#c62828", sym: "✘" },
  failed: { fill: "#f1dede", stroke: "#8e4b4b", sym: "?" },
  disputed: { fill: "#e7e1f5", stroke: "#6a4fa3", sym: "⚑" },
  unchecked: { fill: "#eeeeee", stroke: "#8a8a8a", sym: "○" },
  definition: { fill: "#ffffff", stroke: "#1f5fa8", sym: "≔" },
};

function wrap(s: string, max: number): string[] {
  if (s.length <= max) return [s];
  const cut = s.lastIndexOf(" ", max);
  const i = cut > max / 2 ? cut : max;
  const rest = s.slice(i).trim();
  return [s.slice(0, i), rest.length > max ? rest.slice(0, max - 1) + "…" : rest];
}

export function renderSvg(bp: Blueprint): string {
  const { placed, width, height } = layout(bp);
  const at = new Map(placed.map((p) => [p.node.id, p]));
  const byLayer = new Map<number, Placed[]>();
  for (const p of placed) (byLayer.get(p.layer) ?? byLayer.set(p.layer, []).get(p.layer)!).push(p);
  const edges = bp.edges.map((e) => {
    const a = at.get(e.from), b = at.get(e.to);
    if (!a || !b) return "";
    const x1 = a.x + NODE_W / 2, y1 = a.y + NODE_H, x2 = b.x + NODE_W / 2, y2 = b.y;
    let d: string;
    if (b.layer <= a.layer) {
      d = `M${x1},${a.y} C${x1 + 80},${a.y - 60} ${x2 + 80},${y2 + NODE_H + 60} ${x2},${y2 + NODE_H}`;
    } else {
      // Edges that skip layers go around the boxes in between instead of through them.
      const pts: [number, number][] = [[x1, y1]];
      for (let k = a.layer + 1; k < b.layer; k++) {
        const t = (k - a.layer) / (b.layer - a.layer);
        let x = x1 + (x2 - x1) * t;
        const rowY = (byLayer.get(k)?.[0]?.y ?? 0);
        for (const p of byLayer.get(k) ?? []) {
          if (x > p.x - GAP_X / 3 && x < p.x + NODE_W + GAP_X / 3) x = (x - p.x < NODE_W / 2) ? p.x - GAP_X / 2 : p.x + NODE_W + GAP_X / 2;
        }
        pts.push([x, rowY - GAP_Y / 4], [x, rowY + NODE_H + GAP_Y / 4]);
      }
      pts.push([x2, y2 - 3]);
      d = `M${pts[0][0]},${pts[0][1]}`;
      for (let i = 1; i < pts.length; i++) {
        const [xa, ya] = pts[i - 1], [xb, yb] = pts[i];
        d += xa === xb ? ` L${xb},${yb}` : ` C${xa},${(ya + yb) / 2} ${xb},${(ya + yb) / 2} ${xb},${yb}`;
      }
    }
    const cls = e.lean ? "edge lean" : "edge cited";
    const title = `${e.from} → ${e.to}: ${e.lean ? "used by the Lean proof" : "cited in the text"}${e.statement ? " (in the statement)" : ""}`;
    return html`<path class="${cls}" d="${d}" marker-end="url(#arrow)" data-from="${e.from}" data-to="${e.to}"><title>${title}</title></path>`;
  });
  const nodes = placed.map(({ node: n, x, y }) => {
    const st = STYLE[n.status];
    const lines = wrap(n.short, 30);
    const text = lines.map((l, i) => html`<text x="${x + 30}" y="${y + 22 + i * 15}" class="nlabel">${l}</text>`);
    const sub = html`<text x="${x + 30}" y="${y + NODE_H - 9}" class="nsub">${SHORT_STATUS[n.status]}${n.proofDeferred ? " · proof later" : ""}</text>`;
    const titleText = `${n.name} (line ${n.line}${n.proofDeferred ? `, proof at line ${n.proofLine}` : ""})\n${n.detail}`;
    return html`<g class="node" tabindex="0" role="button" data-id="${n.id}" data-line="${n.line}">
<title>${titleText}</title>
<rect x="${x}" y="${y}" width="${NODE_W}" height="${NODE_H}" rx="${n.role === "definition" ? 2 : 9}" fill="${st.fill}" stroke="${st.stroke}" stroke-width="${n.status === "fully_certified" ? 2.5 : 1.5}"${st.dash ? html` stroke-dasharray="${st.dash}"` : ""}/>
<text x="${x + 10}" y="${y + 23}" class="nsym" fill="${st.stroke}">${st.sym}</text>${text}${sub}</g>`;
  });
  return html`<svg id="graph" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${Math.max(width, 300)} ${Math.max(height, 120)}" width="${Math.max(width, 300)}" height="${Math.max(height, 120)}" role="img" aria-label="Dependency graph of the results in ${bp.file}">
<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#888"/></marker></defs>
${joinHtml(edges, "\n")}
${joinHtml(nodes, "\n")}
</svg>`.value;
}

export function renderBlueprintHtml(bp: Blueprint, opts: { interactive: boolean; cspSource?: string; nonce?: string }): string {
  const order = STATUS_ORDER;
  const results = bp.nodes.filter((n) => n.role === "result");
  const summary = joinHtml(
    order.filter((s) => bp.counts[s]).map((s) => html`<span class="pill" style="border-color:${STYLE[s].stroke};background:${STYLE[s].fill}">${STYLE[s].sym} ${bp.counts[s]} ${statusText(s)}</span>`),
    " ",
  );
  const legend = html`${order.concat(["definition"]).map((s) => html`<span class="lg"><svg width="26" height="16"><rect x="1" y="1" width="24" height="14" rx="4" fill="${STYLE[s].fill}" stroke="${STYLE[s].stroke}"${STYLE[s].dash ? html` stroke-dasharray="${STYLE[s].dash}"` : ""}/></svg>${STYLE[s].sym} ${statusText(s)}</span>`)}<span class="lg"><svg width="34" height="10"><line x1="0" y1="5" x2="34" y2="5" class="edge lean"/></svg>used by the Lean proof</span><span class="lg"><svg width="34" height="10"><line x1="0" y1="5" x2="34" y2="5" class="edge cited"/></svg>cited in the text only</span>`;
  const rows = joinHtml(results.sort((a, b) => a.line - b.line).map((n) => {
    const st = STYLE[n.status];
    const btn = opts.interactive && n.status !== "fully_certified" && n.status !== "certified"
      ? html`<button data-check="${n.line}">${n.status === "unchecked" ? "Check" : "Re-check"}</button>` : "";
    const need = opts.interactive && n.status === "certified" && n.missing.length
      ? html`<button data-checkfor="${n.id}">Check what it assumes</button>` : "";
    return html`<tr><td><span class="sym" style="color:${st.stroke}">${st.sym}</span></td><td><a href="#" data-goto="${n.line}">${n.name}</a></td><td>${n.line}${n.proofDeferred ? ` (proof ${n.proofLine})` : ""}</td><td>${n.detail}</td><td>${btn}${need}</td></tr>`;
  }), "\n");
  const csp = opts.cspSource
    ? html`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${opts.cspSource} 'unsafe-inline'; script-src 'nonce-${opts.nonce ?? ""}';">` : "";
  const unchecked = bp.counts.unchecked + bp.counts.stale;
  return html`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">${csp}<title>Leanify blueprint: ${bp.file}</title>
<style>
body { font-family: var(--vscode-font-family, system-ui, sans-serif); color: var(--vscode-foreground, #222); background: var(--vscode-editor-background, #fff); margin: 0; padding: 12px 16px; }
h1 { font-size: 1.15em; margin: 0 0 6px; } .muted { opacity: .75; font-size: .9em; }
.pill { display: inline-block; border: 1px solid; border-radius: 10px; padding: 1px 8px; margin: 2px 2px 2px 0; color: #222; font-size: .9em; }
.legend { margin: 8px 0; font-size: .85em; } .lg { display: inline-flex; align-items: center; gap: 4px; margin-right: 14px; }
#wrap { border: 1px solid var(--vscode-panel-border, #ccc); border-radius: 6px; overflow: auto; max-height: 70vh; background: var(--vscode-editor-background, #fff); }
svg text { font-family: var(--vscode-font-family, system-ui, sans-serif); }
.nlabel { font-size: 12.5px; fill: #1b1b1b; font-weight: 600; } .nsub { font-size: 11px; fill: #444; } .nsym { font-size: 16px; font-weight: 700; }
.node { cursor: ${opts.interactive ? "pointer" : "default"}; } .node:hover rect, .node:focus rect { filter: brightness(0.95); stroke-width: 3; } .node:focus { outline: none; }
.edge { fill: none; stroke: #8a8a8a; stroke-width: 1.4; } .edge.lean { stroke: #2e7d32; stroke-width: 1.8; } .edge.cited { stroke-dasharray: 5 4; }
.dim { opacity: .18; } .hl .edge, path.hl { stroke-width: 3; }
table { border-collapse: collapse; margin-top: 14px; width: 100%; font-size: .92em; } td, th { text-align: left; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border, #ddd); vertical-align: top; }
.sym { font-weight: 700; } a { color: var(--vscode-textLink-foreground, #0b62c4); }
button { font: inherit; padding: 2px 10px; margin-right: 4px; color: var(--vscode-button-foreground, #fff); background: var(--vscode-button-background, #0b62c4); border: none; border-radius: 3px; cursor: pointer; }
button.secondary { color: var(--vscode-button-secondaryForeground, #222); background: var(--vscode-button-secondaryBackground, #ddd); }
.toolbar { margin: 6px 0; }
@media print {
  body { padding: 0; color: #222; background: #fff; }
  #wrap { overflow: visible; max-height: none; border: none; }
  #graph { width: 100%; height: auto; max-height: 92vh; }
  .toolbar, button { display: none; }
  table { break-before: page; }
  tr { break-inside: avoid; }
}
</style></head><body>
<h1>Blueprint: ${bp.file}</h1>
<div>${summary.value ? summary : html`<span class="muted">No theorem-like environments found.</span>`}</div>
<div class="muted">An arrow A → B means B depends on A. A result is <b>fully certified</b> when Lean certified it and everything its Lean proof assumed is fully certified too. Nothing here is run until you ask.</div>
${opts.interactive ? html`<div class="toolbar">${unchecked ? html`<button id="checkAll">Check ${unchecked} unchecked / out-of-date result${unchecked > 1 ? "s" : ""}</button>` : ""}<button class="secondary" id="export">Export HTML</button><button class="secondary" id="refresh">Refresh</button></div>` : ""}
<div class="legend">${legend}</div>
<div id="wrap">${raw(renderSvg(bp))}</div>
<table><thead><tr><th></th><th>Result</th><th>Line</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table>
<script${opts.nonce ? html` nonce="${opts.nonce}"` : ""}>
(function () {
  const vscode = ${raw(opts.interactive ? "acquireVsCodeApi()" : "null")};
  const post = (m) => vscode && vscode.postMessage(m);
  const svg = document.getElementById("graph");
  const edges = [...svg.querySelectorAll("path.edge")];
  function highlight(id) {
    const keep = new Set([id]);
    if (id) {
      // everything upstream and downstream of id
      let grow = true; const up = new Set([id]), down = new Set([id]);
      while (grow) { grow = false; for (const e of edges) {
        const f = e.dataset.from, t = e.dataset.to;
        if (up.has(t) && !up.has(f)) { up.add(f); grow = true; }
        if (down.has(f) && !down.has(t)) { down.add(t); grow = true; } } }
      up.forEach((x) => keep.add(x)); down.forEach((x) => keep.add(x));
    }
    for (const g of svg.querySelectorAll(".node")) g.classList.toggle("dim", !!id && !keep.has(g.dataset.id));
    for (const e of edges) e.classList.toggle("dim", !!id && !(keep.has(e.dataset.from) && keep.has(e.dataset.to)));
  }
  let selected = null;
  for (const g of svg.querySelectorAll(".node")) {
    g.addEventListener("click", () => { selected = selected === g.dataset.id ? null : g.dataset.id; highlight(selected); if (selected) post({ type: "goto", line: +g.dataset.line }); });
    g.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); g.dispatchEvent(new Event("click")); } });
  }
  document.addEventListener("click", (ev) => {
    const t = ev.target.closest("[data-goto],[data-check],[data-checkfor]");
    if (!t) return;
    ev.preventDefault();
    if (t.dataset.goto) post({ type: "goto", line: +t.dataset.goto });
    if (t.dataset.check) post({ type: "check", line: +t.dataset.check });
    if (t.dataset.checkfor) post({ type: "checkFor", id: t.dataset.checkfor });
  });
  const on = (id, f) => { const el = document.getElementById(id); if (el) el.addEventListener("click", f); };
  on("checkAll", () => post({ type: "checkAll" }));
  on("export", () => post({ type: "export" }));
  on("refresh", () => post({ type: "refresh" }));
})();
</script></body></html>`.value;
}

/** Graphviz DOT, for people who want to lay the graph out themselves. */
export function renderDot(bp: Blueprint): string {
  const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n")}"`;
  const lines = [`digraph blueprint {`, `  rankdir=TB; node [shape=box, style="rounded,filled", fontname="Helvetica"];`];
  for (const n of bp.nodes) {
    const st = STYLE[n.status];
    lines.push(`  ${q(n.id)} [label=${q(`${st.sym} ${n.short}`)}+"\\n"+${q(statusText(n.status))}, fillcolor=${q(st.fill)}, color=${q(st.stroke)}${n.role === "definition" ? ", shape=box, style=filled" : ""}];`);
  }
  for (const e of bp.edges) lines.push(`  ${q(e.from)} -> ${q(e.to)}${e.lean ? ` [color="#2e7d32"]` : ` [style=dashed]`};`);
  lines.push("}");
  return lines.join("\n");
}

/** Plain-text table for the CLI. */
export function renderText(bp: Blueprint): string {
  const rows = bp.nodes.filter((n) => n.role === "result").sort((a, b) => a.line - b.line)
    .map((n) => `${STYLE[n.status].sym} ${String(n.line).padStart(5)}  ${n.name}${n.proofDeferred ? ` (proof at line ${n.proofLine})` : ""}\n         ${n.detail}`);
  const order = STATUS_ORDER;
  return rows.join("\n") + "\n\n" + order.filter((s) => bp.counts[s]).map((s) => `${bp.counts[s]} ${statusText(s)}`).join(", ");
}
