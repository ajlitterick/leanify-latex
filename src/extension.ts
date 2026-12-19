import * as vscode from "vscode";
import * as crypto from "crypto";
import * as os from "os";
import * as path from "path";
import * as fs from "fs";
import { configProblem, describeAgent } from "./config";
import { parseTex, envAtLine, TexDocument, TexEnv } from "./tex/parse";
import { dependencyOrder } from "./tex/deps";
import { runCheck, verdictLabel } from "./pipeline";
import { makeRunner, smokeTest, libraryTest, libraryTestAdvice } from "./lean/runner";
import { formatDiagnostics } from "./lean/diagnostics";
import { LeanifyResult } from "./agent/types";
import { cacheDirFor, cacheKey } from "./cache";
import { Blueprint, BpNode, buildBlueprint, renderBlueprintHtml, statusText } from "./blueprint";
import { showResult } from "./ui/resultView";
import { getConfig, getSecrets, setupProvider, setupLean, clearKeys } from "./ui/setup";
import { isAuthError, isCancelled } from "./util/errors";

const TEX_SELECTOR: vscode.DocumentSelector = [
  { language: "latex" }, { language: "tex" }, { language: "doctex" }, { pattern: "**/*.tex" },
];

class ExtensionState {
  output!: vscode.OutputChannel;
  diagnostics!: vscode.DiagnosticCollection;
  statusItem!: vscode.StatusBarItem;
  deco!: Record<"ok" | "partial" | "bad" | "running", vscode.TextEditorDecorationType>;
  readonly lensEmitter = new vscode.EventEmitter<void>();
  /** Results that are not cached (no submission, e.g. a timeout), by cache key, for this session. */
  readonly sessionResults = new Map<string, LeanifyResult>();
  /** Running jobs: `${uri}#${env.id}` -> abort controller. */
  readonly running = new Map<string, AbortController>();
  lastResult: { r: LeanifyResult; texStatement: string } | undefined;
  /** Bumped whenever a check finishes or the cache is cleared, to invalidate the memo below. */
  generation = 0;
  readonly memo = new Map<string, { version: number; gen: number; doc: TexDocument; bp: Blueprint }>();
  readonly blueprintPanels = new Map<string, vscode.WebviewPanel>();

  abortAll() {
    for (const a of this.running.values()) a.abort();
  }
}

const state = new ExtensionState();

function isTex(doc: vscode.TextDocument) {
  return ["latex", "tex", "doctex"].includes(doc.languageId) || doc.fileName.toLowerCase().endsWith(".tex");
}

function workDirFor(doc: vscode.TextDocument): string {
  return doc.uri.scheme === "file" ? path.dirname(doc.uri.fsPath)
    : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? path.join(os.tmpdir(), "leanify");
}

/** Parsed document + blueprint (statuses from the cache), memoised per document version. */
function analyse(doc: vscode.TextDocument): { doc: TexDocument; bp: Blueprint } {
  const k = doc.uri.toString();
  const m = state.memo.get(k);
  if (m && m.version === doc.version && m.gen === state.generation) return m;
  const tex = parseTex(doc.getText());
  const bp = buildBlueprint(tex, path.basename(doc.fileName), cacheDirFor(workDirFor(doc)), (e) => state.sessionResults.get(cacheKey(tex, e)));
  const v = { version: doc.version, gen: state.generation, doc: tex, bp };
  state.memo.set(k, v);
  return v;
}

export function activate(ctx: vscode.ExtensionContext) {
  state.output = vscode.window.createOutputChannel("Leanify");
  state.diagnostics = vscode.languages.createDiagnosticCollection("leanify");
  state.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  state.statusItem.command = "leanify.showResult";
  const icon = (f: string) => ctx.asAbsolutePath(path.join("media", f));
  state.deco = {
    ok: vscode.window.createTextEditorDecorationType({ gutterIconPath: icon("ok.svg"), gutterIconSize: "contain", overviewRulerColor: "#2e7d32", overviewRulerLane: vscode.OverviewRulerLane.Left }),
    partial: vscode.window.createTextEditorDecorationType({ gutterIconPath: icon("partial.svg"), gutterIconSize: "contain", overviewRulerColor: "#f9a825", overviewRulerLane: vscode.OverviewRulerLane.Left }),
    bad: vscode.window.createTextEditorDecorationType({ gutterIconPath: icon("bad.svg"), gutterIconSize: "contain", overviewRulerColor: "#c62828", overviewRulerLane: vscode.OverviewRulerLane.Left }),
    running: vscode.window.createTextEditorDecorationType({ gutterIconPath: icon("running.svg"), gutterIconSize: "contain" }),
  };
  ctx.subscriptions.push(state.output, state.diagnostics, state.statusItem, ...Object.values(state.deco));

  ctx.subscriptions.push(vscode.languages.registerCodeLensProvider(TEX_SELECTOR, { provideCodeLenses, onDidChangeCodeLenses: state.lensEmitter.event }));

  ctx.subscriptions.push(
    vscode.commands.registerCommand("leanify.checkAtCursor", (uri?: vscode.Uri, line?: number) => checkAtCursor(ctx, uri, line, false)),
    vscode.commands.registerCommand("leanify.recheck", (uri?: vscode.Uri, line?: number) => checkAtCursor(ctx, uri, line, true)),
    vscode.commands.registerCommand("leanify.showBlueprint", (uri?: vscode.Uri) => showBlueprint(ctx, uri)),
    vscode.commands.registerCommand("leanify.correct", (uri?: vscode.Uri, id?: string) => correct(ctx, uri, id)),
    vscode.commands.registerCommand("leanify.dispute", (uri?: vscode.Uri, id?: string) => dispute(uri, id)),
    vscode.commands.registerCommand("leanify.testConnection", testConnection),
    vscode.commands.registerCommand("leanify.chooseProvider", () => setupProvider(ctx)),
    vscode.commands.registerCommand("leanify.configureLean", () => setupLean()),
    vscode.commands.registerCommand("leanify.clearKeys", () => clearKeys(ctx)),
    vscode.commands.registerCommand("leanify.cancel", () => state.abortAll()),
    vscode.commands.registerCommand("leanify.showResult", (uri?: vscode.Uri, id?: string) => {
      if (uri && id) {
        const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
        const a = doc && analyse(doc);
        const n = a?.bp.nodes.find((x) => x.id === id);
        if (n?.result) return showResult(n.result, n.statement, { disputed: a!.doc.envs.find((e) => e.id === id)?.disputed?.text });
      }
      if (state.lastResult) showResult(state.lastResult.r, state.lastResult.texStatement);
      else vscode.window.showInformationMessage("Leanify: no result yet.");
    }),
    vscode.commands.registerCommand("leanify.clearCache", () => {
      const dirs = new Set<string>();
      for (const f of vscode.workspace.workspaceFolders ?? []) dirs.add(cacheDirFor(f.uri.fsPath));
      const ed = vscode.window.activeTextEditor;
      if (ed) dirs.add(cacheDirFor(workDirFor(ed.document)));
      for (const d of dirs) if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
      state.sessionResults.clear();
      state.generation++;
      refreshAll();
      vscode.window.showInformationMessage("Leanify: cache cleared.");
    }),
  );

  let timer: NodeJS.Timeout | undefined;
  const refreshSoon = () => { clearTimeout(timer); timer = setTimeout(refreshAll, 400); };
  ctx.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => { if (isTex(e.document)) refreshSoon(); }),
    vscode.workspace.onDidOpenTextDocument((d) => { if (isTex(d)) refreshSoon(); }),
    vscode.window.onDidChangeVisibleTextEditors(refreshSoon),
    vscode.workspace.onDidCloseTextDocument((d) => { state.diagnostics.delete(d.uri); state.memo.delete(d.uri.toString()); }),
  );
  updateStatus();
  refreshSoon();
}

export function deactivate() {
  state.abortAll();
}

function lensTitle(n: BpNode): string {
  const r = n.result!;
  switch (n.status) {
    case "fully_certified": return `$(pass-filled) Lean: ${r.deps.length ? "fully certified" : "certified"}`;
    case "certified": return `$(pass) Lean: ${n.detail}`;
    case "stale": return `$(history) Lean: ${verdictLabel(r)}, but ${n.detail}`;
    case "false": case "failed": return `$(error) Lean: ${verdictLabel(r)}`;
    case "disputed": return `$(comment-discussion) Lean: ${verdictLabel(r)} (disputed by you)`;
    default: return `$(warning) Lean: ${verdictLabel(r)}`;
  }
}

function provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
  const lenses: vscode.CodeLens[] = [];
  const { doc: tex, bp } = analyse(doc);
  const byId = new Map(bp.nodes.map((n) => [n.id, n]));
  for (const e of tex.envs) {
    if (e.role !== "result") continue;
    const n = byId.get(e.id)!;
    // Lenses above the statement and, for a proof given later in the paper, above that proof too.
    const at = [e.beginLine, ...(e.proof?.deferred ? [e.proof.beginLine] : [])];
    for (const line of at) {
      const range = new vscode.Range(line - 1, 0, line - 1, 0);
      const prefix = line === e.beginLine ? "" : `${n.short}: `;
      if (state.running.has(`${doc.uri}#${e.id}`)) {
        lenses.push(new vscode.CodeLens(range, { title: `$(sync~spin) ${prefix}Checking in Lean...`, command: "leanify.cancel", tooltip: "Click to cancel" }));
        continue;
      }
      if (n.result) {
        lenses.push(new vscode.CodeLens(range, { title: prefix + lensTitle(n), command: "leanify.showResult", arguments: [doc.uri, e.id], tooltip: n.detail }));
        lenses.push(new vscode.CodeLens(range, { title: "Re-check", command: n.status === "stale" ? "leanify.checkAtCursor" : "leanify.recheck", arguments: [doc.uri, e.beginLine] }));
        if (line === e.beginLine && ["false", "problem", "failed", "literature", "computation", "beyond_library"].includes(n.status))
          lenses.push(new vscode.CodeLens(range, { title: "Wrong?", command: "leanify.correct", arguments: [doc.uri, e.id],
            tooltip: "Tell Leanify what it got wrong (e.g. what your notation means) and check again" }));
      } else {
        lenses.push(new vscode.CodeLens(range, { title: `$(verified) ${prefix}Check in Lean`, command: "leanify.checkAtCursor", arguments: [doc.uri, e.beginLine] }));
      }
    }
  }
  return lenses;
}

/** Re-anchor stored results to the current text: update diagnostics, gutter icons and open blueprints. */
function refreshAll() {
  state.lensEmitter.fire();
  for (const doc of vscode.workspace.textDocuments) {
    if (!isTex(doc)) continue;
    const { doc: tex, bp } = analyse(doc);
    const byId = new Map(bp.nodes.map((n) => [n.id, n]));
    const diags: vscode.Diagnostic[] = [];
    const icons: Record<keyof typeof state.deco, vscode.Range[]> = { ok: [], partial: [], bad: [], running: [] };
    for (const e of tex.envs.filter((x) => x.role === "result")) {
      const lines = [e.beginLine, ...(e.proof?.deferred ? [e.proof.beginLine] : [])].map((l) => new vscode.Range(l - 1, 0, l - 1, 0));
      if (state.running.has(`${doc.uri}#${e.id}`)) { icons.running.push(...lines); continue; }
      const n = byId.get(e.id);
      const r = n?.result;
      if (!n || !r) continue;
      icons[n.status === "fully_certified" ? "ok" : n.status === "false" || n.status === "failed" ? "bad" : "partial"].push(...lines);
      if (n.status === "stale") continue; // out of date: no diagnostics from it
      if (n.status === "disputed") {
        const l = Math.max(0, (e.disputed?.line ?? e.beginLine) - 1);
        diags.push(mkDiag(new vscode.Range(l, 0, l, doc.lineAt(Math.min(l, doc.lineCount - 1)).text.length),
          `Leanify said: ${verdictLabel(r)}. You dispute this, so it is not counted as certified.`, vscode.DiagnosticSeverity.Information));
        continue;
      }
      const at = (texLine: number) => {
        const l = Math.min(Math.max(texLine - 1, 0), doc.lineCount - 1);
        const text = doc.lineAt(l);
        return new vscode.Range(l, text.firstNonWhitespaceCharacterIndex, l, text.text.length);
      };
      if (r.verdict === "refuted") {
        diags.push(mkDiag(at(r.firstProblem?.tex_line ?? e.beginLine), `Leanify: the statement is false (counterexample checked in Lean). ${r.firstProblem?.explanation ?? r.summary}`, vscode.DiagnosticSeverity.Error));
      } else if (r.firstProblem) {
        const sev = r.firstProblem.kind === "false_step" ? vscode.DiagnosticSeverity.Error
          : ["missing_mathlib", "cited_literature", "computation"].includes(r.firstProblem.kind) ? vscode.DiagnosticSeverity.Information : vscode.DiagnosticSeverity.Warning;
        diags.push(mkDiag(at(r.firstProblem.tex_line), `Leanify (${r.firstProblem.kind.replace(/_/g, " ")}): ${r.firstProblem.explanation}`, sev));
      } else if (r.verdict === "rejected" || r.verdict === "unformalisable") {
        diags.push(mkDiag(at(e.beginLine), `Leanify: ${verdictLabel(r)}. ${r.summary}`, vscode.DiagnosticSeverity.Information));
      }
      for (const u of r.unusedHypotheses) {
        const h = r.hypotheses.find((x) => x.lean_name === u);
        diags.push(mkDiag(at(h?.tex_line ?? e.beginLine),
          `Leanify: hypothesis ${h ? `"${h.tex}"` : u} is not needed: the proof still goes through in Lean without it.`, vscode.DiagnosticSeverity.Warning));
      }
      for (const s of r.strengthenings.filter((s) => s.verified)) {
        diags.push(mkDiag(at(e.beginLine), `Leanify: verified stronger version: ${s.description}`, vscode.DiagnosticSeverity.Hint));
      }
    }
    state.diagnostics.set(doc.uri, diags);
    for (const ed of vscode.window.visibleTextEditors.filter((x) => x.document === doc))
      for (const k of Object.keys(state.deco) as (keyof typeof state.deco)[]) ed.setDecorations(state.deco[k], icons[k]);
    const panel = state.blueprintPanels.get(doc.uri.toString());
    if (panel) renderPanel(panel, bp);
  }
}

function mkDiag(range: vscode.Range, msg: string, sev: vscode.DiagnosticSeverity) {
  const d = new vscode.Diagnostic(range, msg, sev);
  d.source = "Leanify";
  return d;
}

function updateStatus() {
  if (state.running.size) {
    state.statusItem.text = `$(sync~spin) Leanify: ${state.running.size} check${state.running.size > 1 ? "s" : ""} running`;
    state.statusItem.tooltip = "Click to show the last result. Use 'Leanify: Cancel running checks' to stop.";
    state.statusItem.show();
  } else if (state.lastResult) {
    state.statusItem.text = `${state.lastResult.r.verdict === "certified" ? "$(pass-filled)" : "$(warning)"} Leanify`;
    state.statusItem.tooltip = `${state.lastResult.r.env.displayName}: ${verdictLabel(state.lastResult.r)}`;
    state.statusItem.show();
  } else state.statusItem.hide();
}

async function ensureConfigured(ctx: vscode.ExtensionContext) {
  const cfg = getConfig();
  const secrets = await getSecrets(ctx, cfg);
  const problem = configProblem(cfg, secrets);
  if (!problem) return { cfg, secrets };
  const pick = await vscode.window.showErrorMessage(`Leanify: ${problem.message}`, problem.area === "runner" ? "Configure Lean" : "Choose model provider", "Open settings");
  if (pick === "Configure Lean") vscode.commands.executeCommand("leanify.configureLean");
  else if (pick === "Choose model provider") vscode.commands.executeCommand("leanify.chooseProvider");
  else if (pick) vscode.commands.executeCommand("workbench.action.openSettings", "leanify");
  return undefined;
}

async function checkAtCursor(ctx: vscode.ExtensionContext, uri: vscode.Uri | undefined, line: number | undefined, force: boolean) {
  let doc: vscode.TextDocument | undefined;
  if (uri) doc = await vscode.workspace.openTextDocument(uri);
  else doc = vscode.window.activeTextEditor?.document;
  if (!doc || !isTex(doc)) { vscode.window.showWarningMessage("Leanify: open a .tex file first."); return; }
  if (line === undefined) line = (vscode.window.activeTextEditor?.selection.active.line ?? 0) + 1;
  const tex = analyse(doc).doc;
  const env = envAtLine(tex, line);
  if (!env) {
    const orphan = tex.orphanProofs.find((p) => line! >= p.beginLine && line! <= p.endLine);
    vscode.window.showWarningMessage(orphan
      ? `Leanify: cannot tell which result this proof belongs to (${orphan.reason}).`
      : "Leanify: put the cursor inside a theorem/lemma/proposition (or its proof).");
    return;
  }
  const conf = await ensureConfigured(ctx);
  if (!conf) return;
  try {
    const result = await runOne(ctx, doc, tex, env, conf, { force, title: `Leanify: checking ${env.displayKind}${env.label ? ` ${env.label}` : ""}` });
    if (result) showResult(result, env.body, { disputed: env.disputed?.text });
  } catch (e: any) {
    await reportError(e);
  }
}

/** Run one check with progress UI; returns undefined if it was already running. Throws on error. */
async function runOne(
  ctx: vscode.ExtensionContext, doc: vscode.TextDocument, tex: TexDocument, env: TexEnv,
  conf: { cfg: ReturnType<typeof getConfig>; secrets: Awaited<ReturnType<typeof getSecrets>> },
  opts: { force: boolean; title: string; signal?: AbortSignal },
): Promise<LeanifyResult | undefined> {
  const jobKey = `${doc.uri}#${env.id}`;
  if (state.running.has(jobKey)) { vscode.window.showInformationMessage("Leanify: already checking this result."); return; }
  const text = doc.getText();
  const ac = new AbortController();
  opts.signal?.addEventListener("abort", () => ac.abort());
  state.running.set(jobKey, ac);
  updateStatus(); refreshAll();
  state.output.appendLine(`\n=== ${new Date().toLocaleTimeString()} ${path.basename(doc.fileName)}:${env.beginLine} (${describeAgent(conf.cfg)})`);
  state.output.show(true);
  try {
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: opts.title, cancellable: true },
      async (progress, token) => {
        token.onCancellationRequested(() => ac.abort());
        return runCheck({
          texText: text, texFile: doc.uri.fsPath, line: env.beginLine, doc: tex, target: env,
          config: conf.cfg, secrets: conf.secrets, workDir: workDirFor(doc),
          extensionRoot: ctx.extensionPath, nodeExecutable: process.execPath, signal: ac.signal, useCache: !opts.force,
          log: (s) => { state.output.appendLine(s); progress.report({ message: s.length > 90 ? s.slice(0, 90) + "..." : s }); },
        });
      });
    state.sessionResults.set(cacheKey(tex, env), result);
    state.lastResult = { r: result, texStatement: env.body };
    state.output.appendLine(`== ${verdictLabel(result)}: ${result.summary}`);
    return result;
  } finally {
    state.running.delete(jobKey);
    state.generation++;
    updateStatus(); refreshAll();
  }
}

async function reportError(e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  state.output.appendLine(`ERROR: ${msg}`);
  if (isCancelled(e)) return;
  const pick = await vscode.window.showErrorMessage(`Leanify: ${msg}`, ...(isAuthError(e) ? ["Choose model provider"] : []), "Show log");
  if (pick === "Choose model provider") vscode.commands.executeCommand("leanify.chooseProvider");
  else if (pick === "Show log") state.output.show();
}

// ---------------------------------------------------------------------------------------------
// Telling Leanify it is wrong: notes and disputes are LaTeX comments in the paper itself.

async function resolveTarget(uri?: vscode.Uri, id?: string): Promise<{ doc: vscode.TextDocument; env: TexEnv } | undefined> {
  const doc = uri ? await vscode.workspace.openTextDocument(uri) : vscode.window.activeTextEditor?.document;
  if (!doc || !isTex(doc)) { vscode.window.showWarningMessage("Leanify: open a .tex file first."); return; }
  const tex = parseTex(doc.getText());
  const env = id ? tex.envs.find((e) => e.id === id)
    : envAtLine(tex, (vscode.window.activeTextEditor?.selection.active.line ?? 0) + 1);
  if (!env) { vscode.window.showWarningMessage("Leanify: could not find that result in the file (was it edited?)."); return; }
  return { doc, env };
}

/** Insert a comment line just above the result's \begin line, with the same indentation. */
async function insertAbove(doc: vscode.TextDocument, env: TexEnv, comment: string) {
  const line = doc.lineAt(env.beginLine - 1);
  const indent = line.text.slice(0, line.firstNonWhitespaceCharacterIndex);
  const edit = new vscode.WorkspaceEdit();
  edit.insert(doc.uri, new vscode.Position(env.beginLine - 1, 0), `${indent}${comment.replace(/[\r\n]+/g, " ")}\n`);
  await vscode.workspace.applyEdit(edit);
}

async function correct(ctx: vscode.ExtensionContext, uri?: vscode.Uri, id?: string) {
  const t = await resolveTarget(uri, id);
  if (!t) return;
  const text = await vscode.window.showInputBox({
    title: "What did Leanify get wrong?",
    prompt: "Explain it as you would to a colleague, e.g. what your notation means. Saved as a % leanify: comment above the result (invisible in the PDF), then the result is checked again.",
    placeHolder: "e.g. a \\preceq b means a divides b and a < b, as defined in the paragraph before Lemma 3",
    ignoreFocusOut: true,
  });
  if (!text?.trim()) return;
  const scope = await vscode.window.showQuickPick([
    { label: "This result only", description: "% leanify: ...", all: false },
    { label: "The whole paper", description: "% leanify(all): ... (every result is checked against it; the others become out of date)", all: true },
  ], { title: "Where does this apply?" });
  if (!scope) return;
  await insertAbove(t.doc, t.env, `% leanify${scope.all ? "(all)" : ""}: ${text.trim()}`);
  const env = parseTex(t.doc.getText()).envs.find((e) => e.id === t.env.id);
  if (env) await checkAtCursor(ctx, t.doc.uri, env.beginLine, true);
}

async function dispute(uri?: vscode.Uri, id?: string) {
  const t = await resolveTarget(uri, id);
  if (!t) return;
  if (t.env.disputed) {
    const pick = await vscode.window.showInformationMessage(`Leanify: you already dispute this verdict${t.env.disputed.text ? ` ("${t.env.disputed.text}")` : ""}.`, "Withdraw the dispute");
    if (pick) {
      const start = t.doc.lineAt(t.env.disputed.line - 1).range.start;
      const endLine = Math.min((t.env.disputed.endLine ?? t.env.disputed.line) - 1, t.doc.lineCount - 1);
      const end = t.doc.lineAt(endLine).rangeIncludingLineBreak.end;
      const edit = new vscode.WorkspaceEdit();
      edit.delete(t.doc.uri, new vscode.Range(start, end));
      await vscode.workspace.applyEdit(edit);
    }
    return;
  }
  const reason = await vscode.window.showInputBox({
    title: "Dispute Leanify's verdict",
    prompt: "Why is the verdict wrong? (optional) Saved as a % leanify-disputed: comment. The result is then shown as disputed, never as certified, and is not checked again. To have Leanify try again with your explanation, use 'This is wrong…' instead.",
    ignoreFocusOut: true,
  });
  if (reason === undefined) return;
  await insertAbove(t.doc, t.env, `% leanify-disputed: ${reason.trim()}`.trimEnd());
}

// ---------------------------------------------------------------------------------------------
// Blueprint panel

async function showBlueprint(ctx: vscode.ExtensionContext, uri?: vscode.Uri) {
  const doc = uri ? await vscode.workspace.openTextDocument(uri) : vscode.window.activeTextEditor?.document;
  if (!doc || !isTex(doc)) { vscode.window.showWarningMessage("Leanify: open a .tex file first."); return; }
  const key = doc.uri.toString();
  let panel = state.blueprintPanels.get(key);
  if (panel) { panel.reveal(vscode.ViewColumn.Beside); renderPanel(panel, analyse(doc).bp); return; }
  panel = vscode.window.createWebviewPanel("leanifyBlueprint", `Blueprint: ${path.basename(doc.fileName)}`, vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
  state.blueprintPanels.set(key, panel);
  panel.onDidDispose(() => state.blueprintPanels.delete(key));
  panel.webview.onDidReceiveMessage(async (m) => {
    if (!m || typeof m !== "object") return;
    const d = await vscode.workspace.openTextDocument(doc.uri);
    if (m.type === "goto" && typeof m.line === "number" && Number.isFinite(m.line)) {
      const ed = await vscode.window.showTextDocument(d, { viewColumn: vscode.ViewColumn.One, preserveFocus: false });
      const pos = new vscode.Position(Math.max(0, Math.trunc(m.line) - 1), 0);
      ed.selection = new vscode.Selection(pos, pos);
      ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    } else if (m.type === "check" && typeof m.line === "number" && Number.isFinite(m.line)) {
      await checkAtCursor(ctx, d.uri, Math.trunc(m.line), false);
    } else if (m.type === "checkAll" || (m.type === "checkFor" && typeof m.id === "string")) {
      await checkMany(ctx, d, m.type === "checkFor" ? m.id : undefined);
    } else if (m.type === "export") {
      const target = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(path.join(path.dirname(d.uri.fsPath), path.basename(d.fileName, ".tex") + ".blueprint.html")),
        filters: { HTML: ["html"] },
      });
      if (target) {
        fs.writeFileSync(target.fsPath, renderBlueprintHtml(analyse(d).bp, { interactive: false }), "utf8");
        vscode.window.showInformationMessage(`Leanify: blueprint written to ${target.fsPath}`);
      }
    } else if (m.type === "refresh") {
      state.generation++;
      refreshAll();
    }
  });
  renderPanel(panel, analyse(doc).bp);
}

function renderPanel(panel: vscode.WebviewPanel, bp: Blueprint) {
  const nonce = crypto.randomBytes(16).toString("base64");
  panel.webview.html = renderBlueprintHtml(bp, { interactive: true, cspSource: panel.webview.cspSource, nonce });
}

/**
 * Check several results one after another, in dependency order: all unchecked / out-of-date ones,
 * or (with `forId`) those that stop `forId` from being fully certified.
 */
async function checkMany(ctx: vscode.ExtensionContext, doc: vscode.TextDocument, forId?: string) {
  const { doc: tex, bp } = analyse(doc);
  const byId = new Map(bp.nodes.map((n) => [n.id, n]));
  let ids: Set<string>;
  if (forId) {
    ids = new Set();
    const visited = new Set<string>();
    const visit = (id: string) => {
      if (visited.has(id)) return;
      visited.add(id);
      const n = byId.get(id);
      if (!n) return;
      if (n.status === "unchecked" || n.status === "stale") ids.add(id);
      else if (n.status === "certified") n.missing.forEach(visit);
    };
    byId.get(forId)?.missing.forEach(visit);
  } else {
    ids = new Set(bp.nodes.filter((n) => n.status === "unchecked" || n.status === "stale").map((n) => n.id));
  }
  const todo = dependencyOrder(tex).filter((e) => ids.has(e.id));
  if (!todo.length) {
    const blocked = forId ? byId.get(forId)?.missing.map((m) => byId.get(m)).filter((n) => n && n.status !== "unchecked" && n.status !== "stale") : [];
    vscode.window.showInformationMessage(blocked?.length
      ? `Leanify: nothing left to check; ${blocked.map((n) => `${n!.short} (${statusText(n!.status)})`).join(", ")} needs fixing first.`
      : "Leanify: nothing to check.");
    return;
  }
  const conf = await ensureConfigured(ctx);
  if (!conf) return;
  const names = todo.map((e) => byId.get(e.id)?.short ?? e.id);
  const ok = await vscode.window.showWarningMessage(
    `Leanify: check ${todo.length} result${todo.length > 1 ? "s" : ""} one after another (${describeAgent(conf.cfg)})? Each check uses the model, as a single check does.`,
    { modal: true, detail: names.join("\n") }, "Check them");
  if (ok !== "Check them") return;
  const ac = new AbortController();
  const counts: Record<string, number> = {};
  for (let i = 0; i < todo.length && !ac.signal.aborted; i++) {
    // re-parse each time: the user may keep editing while this runs
    const curTex = analyse(doc).doc;
    const cur = curTex.envs.find((e) => e.id === todo[i].id);
    if (!cur) continue;
    try {
      const r = await runOne(ctx, doc, curTex, cur, conf, { force: false, signal: ac.signal, title: `Leanify (${i + 1}/${todo.length}): checking ${byId.get(cur.id)?.short ?? cur.id}` });
      if (r) counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
    } catch (e: unknown) {
      if (isCancelled(e)) { ac.abort(); break; }
      const msg = e instanceof Error ? e.message : String(e);
      state.output.appendLine(`ERROR on ${cur.id}: ${msg}`);
      const pick = await vscode.window.showErrorMessage(`Leanify: ${msg}`, "Continue with the rest", "Stop");
      if (pick !== "Continue with the rest") break;
    }
  }
  const summary = Object.entries(counts).map(([k, v]) => `${v} ${k.replace(/_/g, " ")}`).join(", ");
  vscode.window.showInformationMessage(`Leanify: finished${summary ? `: ${summary}` : ""}.`, "Show blueprint").then((p) => { if (p) showBlueprint(ctx, doc.uri); });
}

async function testConnection() {
  const cfg = getConfig();
  if (!cfg.runner.projectPath || (cfg.runner.mode === "ssh" && !cfg.runner.host)) {
    const pick = await vscode.window.showErrorMessage("Leanify: Lean is not configured yet.", "Configure Lean");
    if (pick) vscode.commands.executeCommand("leanify.configureLean");
    return;
  }
  const runner = makeRunner(cfg.runner);
  state.output.show(true);
  state.output.appendLine(`\n=== Test connection: ${runner.describe()}`);
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Leanify: testing Lean..." }, async () => {
    try {
      const v = await runner.versionInfo();
      state.output.appendLine(v);
      const r = await smokeTest(runner);
      state.output.appendLine(`smoke test: exit ${r.exitCode} in ${r.seconds.toFixed(1)}s\n${formatDiagnostics(r.diagnostics)}${r.exitCode ? "\n" + r.output : ""}`);
      if (r.exitCode !== 0) { vscode.window.showErrorMessage("Leanify: Lean smoke test failed; see the Leanify output."); return; }
      if (cfg.library.imports.length) {
        const l = await libraryTest(runner, cfg.library.imports);
        state.output.appendLine(`${libraryTestAdvice(l, cfg.library.imports)} [${l.seconds.toFixed(1)}s]\n${formatDiagnostics(l.diagnostics)}${l.exitCode ? "\n" + l.output : ""}`);
        if (l.exitCode !== 0) { vscode.window.showErrorMessage("Leanify: Lean works, but your library could not be imported; see the Leanify output."); return; }
      }
      vscode.window.showInformationMessage(`Leanify: Lean works (${v.split("\n")[0]}; ${r.seconds.toFixed(1)}s)${cfg.library.imports.length ? `, library ${cfg.library.imports.join(", ")} imports` : ""}.`);
    } catch (e: unknown) {
      state.output.appendLine(e instanceof Error ? e.message : String(e));
      vscode.window.showErrorMessage("Leanify: could not reach Lean; see the Leanify output.");
    }
  });
}
