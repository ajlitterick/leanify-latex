import * as vscode from "vscode";
import * as crypto from "crypto";
import { LeanifyResult } from "../agent/types";
import { verdictLabel } from "../pipeline";
import { html, joinHtml, raw, SafeHtml } from "../util/html";

const COLORS: Record<string, string> = {
  certified: "#2e7d32", refuted: "#c62828", step_failed: "#ef6c00", statement_only: "#f9a825",
  unformalisable: "#757575", rejected: "#c62828",
};

let panel: vscode.WebviewPanel | undefined;
let current: LeanifyResult | undefined;

export function showResult(r: LeanifyResult, texStatement: string, opts: { disputed?: string } = {}) {
  current = r;
  if (!panel) {
    panel = vscode.window.createWebviewPanel("leanifyResult", "Leanify result", { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true });
    panel.onDidDispose(() => (panel = undefined));
    panel.webview.onDidReceiveMessage(async (m) => {
      if (!current || !m || typeof m !== "object") return;
      const code = m.which === "explore" ? current.exploreCode ?? "" : current.leanCode;
      if (m.cmd === "open") {
        const doc = await vscode.workspace.openTextDocument({ language: "lean4", content: code });
        await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
      } else if (m.cmd === "copy") {
        await vscode.env.clipboard.writeText(code);
        vscode.window.setStatusBarMessage("Leanify: Lean code copied", 3000);
      } else if (m.cmd === "correct" || m.cmd === "dispute") {
        await vscode.commands.executeCommand(m.cmd === "correct" ? "leanify.correct" : "leanify.dispute", vscode.Uri.file(current.texFile), current.env.id);
      } else if (m.cmd === "jobdir") {
        await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(current.jobDir));
      } else if (m.cmd === "goto" && typeof m.line === "number" && Number.isFinite(m.line)) {
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(current.texFile));
        const ed = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
        const pos = new vscode.Position(Math.max(0, Math.trunc(m.line) - 1), 0);
        ed.selection = new vscode.Selection(pos, pos);
        ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
      }
    });
  }
  panel.title = `Leanify: ${r.env.displayName}`;
  const nonce = crypto.randomBytes(16).toString("base64");
  panel.webview.html = renderResultHtml(r, texStatement, { disputed: opts.disputed, cspSource: panel.webview.cspSource, nonce });
  panel.reveal(undefined, true);
}

export function renderResultHtml(
  r: LeanifyResult, texStatement: string, opts: { disputed?: string; cspSource: string; nonce: string },
): string {
  const { disputed, cspSource, nonce } = opts;
  const color = COLORS[r.verdict] ?? "#555";
  const goto = (line: unknown): SafeHtml => {
    const n = typeof line === "number" && Number.isFinite(line) ? Math.trunc(line) : undefined;
    return n !== undefined ? html`<a href="#" data-cmd="goto" data-line="${n}">line ${n}</a>` : raw("");
  };
  const sec = (title: string, body: SafeHtml): SafeHtml => (body.value.trim() ? html`<h3>${title}</h3>${body}` : raw(""));
  const list = (items: SafeHtml[]): SafeHtml => (items.length ? html`<ul>${items.map((i) => html`<li>${i}</li>`)}</ul>` : raw(""));

  const problem = r.firstProblem
    ? html`<div class="problem"><b>${r.firstProblem.kind.replace(/_/g, " ")}</b>${r.firstProblem.tex_line !== undefined ? html` at ${goto(r.firstProblem.tex_line)}` : ""}: ${r.firstProblem.explanation}</div>`
    : raw("");
  const ctx = list(r.contextUsed.map((c) => html`<b>${c.texRef ?? c.axiom}</b> as <code>${c.axiom}</code>${c.leanStatement ? html`<pre>${c.leanStatement}</pre>` : ""}`));
  const hyps = list(r.hypotheses.map((h) => {
    const red = r.unusedHypotheses.includes(h.lean_name);
    const sus = !red && r.suspectedUnused.includes(h.lean_name);
    const link = h.tex_line !== undefined ? goto(h.tex_line) : raw("");
    return html`<code>${h.lean_name}</code>: ${h.tex}${link.value ? html` (${link})` : ""}${red ? html` <span class="tag warn">redundant: verified in Lean</span>` : sus ? html` <span class="tag">possibly unused (unconfirmed)</span>` : ""}`;
  }));
  const extraUnused = r.unusedHypotheses.filter((u) => !r.hypotheses.some((h) => h.lean_name === u));
  const strong = list(r.strengthenings.map((s) =>
    html`<span class="tag ${s.verified ? "ok" : ""}">${s.verified ? "verified" : "untested"}</span> ${s.description}${s.lean_name ? html` <code>${s.lean_name}</code>` : ""}`));

  const costPart = r.costUsd !== undefined ? ` · ${r.costIsEstimate ? "~" : ""}$${r.costUsd.toFixed(2)}` : "";
  const tokPart = r.tokens ? ` · ${r.tokens.input + (r.tokens.cacheRead ?? 0) + (r.tokens.cacheWrite ?? 0)} in / ${r.tokens.output} out tokens` : "";

  return html`<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 0 1em 2em; line-height: 1.45; }
.verdict { font-size: 1.3em; font-weight: 600; color: white; background: ${color}; padding: .5em .8em; border-radius: 6px; margin-top: 1em; }
.cached { font-size: .7em; opacity: .85; font-weight: normal; }
pre { background: var(--vscode-textCodeBlock-background); padding: .6em; overflow-x: auto; white-space: pre-wrap; border-radius: 4px; }
.side { display: grid; grid-template-columns: 1fr 1fr; gap: 1em; }
.side > div > h4 { margin: .2em 0; }
.problem { border-left: 4px solid ${color}; padding: .4em .8em; background: var(--vscode-inputValidation-warningBackground); }
.tag { font-size: .8em; padding: 1px 6px; border-radius: 8px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
.tag.ok { background: #2e7d32; color: white; } .tag.warn { background: #ef6c00; color: white; }
button { font: inherit; margin-right: .5em; padding: 3px 10px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); border: none; border-radius: 3px; cursor: pointer; }
button:hover { background: var(--vscode-button-hoverBackground); }
.meta { opacity: .7; font-size: .85em; }
.feedback { margin: .8em 0; } button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
.disputed { border-left: 4px solid #6a4fa3; padding: .4em .8em; margin-top: .8em; background: var(--vscode-textBlockQuote-background); }
</style></head><body>
<div class="verdict">${r.env.displayName}: ${verdictLabel(r)}${r.fromCache ? html` <span class="cached">(cached)</span>` : ""}</div>
${disputed !== undefined ? html`<div class="disputed">⚑ You dispute this verdict${disputed ? `: ${disputed}` : ""}. It is not counted as certified. Delete the <code>% leanify-disputed:</code> line to withdraw the dispute.</div>` : ""}
<p>${r.summary}</p>
${problem}
<div class="feedback">
  <button data-cmd="correct" title="Explain the mistake (e.g. what your notation means). It is saved as a % leanify: comment above the result, and the result is checked again.">This is wrong…</button>
  ${disputed === undefined ? html`<button class="secondary" data-cmd="dispute" title="Record that you believe this verdict is wrong, without checking again. Shown as 'disputed' (never as certified).">Dispute…</button>` : ""}
</div>
${r.authorNotes?.length ? html`<details><summary>Your notes sent with this check (${r.authorNotes.length})</summary>${list(r.authorNotes.map((n) => html`${goto(n.line)}: ${n.text}`))}</details>` : ""}
${r.issues.length ? html`<details${raw(r.verdict === "rejected" ? " open" : "")}><summary>Independent verification notes (${r.issues.length})</summary>${list(r.issues.map((i) => html`${i}`))}</details>` : ""}
<h3>Is the formal statement faithful?</h3>
<div class="side">
  <div><h4>Your statement</h4><pre>${texStatement}</pre></div>
  <div><h4>Lean statement, read back</h4><pre>${r.backTranslation}</pre></div>
</div>
<pre>${r.leanStatement}</pre>
${r.leanDefinitions ? html`<details open><summary>Definitions used by the Lean statement (part of its meaning)</summary><pre>${r.leanDefinitions}</pre></details>` : ""}
${r.formalisationNotes ? html`<p><b>Formalisation choices:</b> ${r.formalisationNotes}</p>` : ""}
${sec("Relies on earlier results (stated as axioms: check that these statements are faithful too)", ctx)}
${sec("Hypotheses", hyps)}
${extraUnused.length ? html`<p>Also redundant: ${joinHtml(extraUnused.map((u) => html`<code>${u}</code>`), ", ")}</p>` : ""}
${sec("Stronger versions", strong)}
<h3>Lean file</h3>
<button data-cmd="open">Open in editor</button><button data-cmd="copy">Copy</button>
${r.exploreCode ? html`<button data-cmd="open" data-which="explore">Open strengthenings file</button>` : ""}
<button data-cmd="jobdir">Show job folder</button>
<pre>${r.leanCode}</pre>
<p class="meta">${r.leanVersion.replace(/\n/g, " | ")}<br>${r.agent ?? ""} · ${r.runner} · ${r.seconds}s${costPart}${tokPart} · ${r.timestamp}<br>
Axioms of leanify_main: ${r.axioms.join(", ") || "none"}</p>
<script nonce="${nonce}">
(function () {
  const vscode = acquireVsCodeApi();
  document.addEventListener("click", (ev) => {
    const el = ev.target && ev.target.closest ? ev.target.closest("[data-cmd]") : null;
    if (!el) return;
    ev.preventDefault();
    const msg = { cmd: el.dataset.cmd };
    if (el.dataset.line !== undefined) msg.line = Number(el.dataset.line);
    if (el.dataset.which !== undefined) msg.which = el.dataset.which;
    vscode.postMessage(msg);
  });
})();
</script>
</body></html>`.value;
}
