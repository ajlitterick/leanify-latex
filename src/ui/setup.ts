// Settings, API keys (VS Code SecretStorage = the OS keychain) and the setup commands.

import * as vscode from "vscode";
import {
  LeanifyConfig, RunnerConfig, Secrets, OPENAI_PRESETS, OpenAIPresetId, ProviderId, Effort, secretsFromEnv, defaultConfig,
} from "../config";

export function getConfig(): LeanifyConfig {
  const c = vscode.workspace.getConfiguration("leanify");
  const d = defaultConfig;
  const runner: RunnerConfig = {
    mode: c.get("runner.mode", d.runner.mode),
    projectPath: c.get("runner.projectPath", d.runner.projectPath),
    subdir: c.get("runner.subdir", d.runner.subdir),
    preamble: c.get("runner.preamble", d.runner.preamble),
    warmCommand: c.get("runner.warmCommand", d.runner.warmCommand),
    sshExecutable: c.get("runner.sshExecutable", d.runner.sshExecutable),
    host: c.get("runner.host", d.runner.host),
    sshOptions: c.get("runner.sshOptions", d.runner.sshOptions),
    lakeExecutable: c.get("runner.lakeExecutable", d.runner.lakeExecutable),
    timeoutSeconds: c.get("runner.timeoutSeconds", d.runner.timeoutSeconds),
    keepFiles: c.get("runner.keepFiles", d.runner.keepFiles),
  };
  return {
    runner,
    library: {
      imports: c.get<string[]>("library.imports", d.library.imports).map((m) => m.trim()).filter(Boolean),
      summaryFile: c.get("library.summaryFile", d.library.summaryFile),
      sourceDirs: c.get<string[]>("library.sourceDirs", d.library.sourceDirs).map((x) => x.trim()).filter(Boolean),
    },
    agent: {
      provider: c.get<ProviderId>("provider", d.agent.provider),
      timeoutMinutes: c.get("agent.timeoutMinutes", d.agent.timeoutMinutes),
      maxTurns: c.get("agent.maxTurns", d.agent.maxTurns),
    },
    claudeCode: {
      executable: c.get("claudeCode.executable", d.claudeCode.executable),
      model: c.get("claudeCode.model", d.claudeCode.model),
      maxBudgetUsd: c.get("claudeCode.maxBudgetUsd", d.claudeCode.maxBudgetUsd),
    },
    codex: {
      executable: c.get("codex.executable", d.codex.executable) || d.codex.executable,
      model: c.get("codex.model", d.codex.model),
      reasoningEffort: c.get("codex.reasoningEffort", d.codex.reasoningEffort),
    },
    antigravity: {
      executable: c.get("antigravity.executable", d.antigravity.executable) || d.antigravity.executable,
      model: c.get("antigravity.model", d.antigravity.model),
      effort: c.get("antigravity.effort", d.antigravity.effort),
    },
    anthropic: {
      model: c.get("anthropic.model", d.anthropic.model) || d.anthropic.model,
      effort: c.get<Effort>("anthropic.effort", d.anthropic.effort),
      baseUrl: c.get("anthropic.baseUrl", d.anthropic.baseUrl),
      refusalFallback: c.get("anthropic.refusalFallback", d.anthropic.refusalFallback),
    },
    openai: {
      preset: c.get<OpenAIPresetId>("openai.preset", d.openai.preset),
      baseUrl: c.get("openai.baseUrl", d.openai.baseUrl),
      model: c.get("openai.model", d.openai.model),
      reasoningEffort: c.get("openai.reasoningEffort", d.openai.reasoningEffort),
      maxTokens: c.get("openai.maxTokens", d.openai.maxTokens),
    },
    explore: c.get("explore", d.explore),
    probeUnusedHypotheses: c.get("probeUnusedHypotheses", d.probeUnusedHypotheses),
  };
}

const ANTHROPIC_SECRET = "leanify.key.anthropic";
const openaiSecret = (preset: string) => `leanify.key.openai.${preset}`;

/** Keys from secret storage, falling back to environment variables. */
export async function getSecrets(ctx: vscode.ExtensionContext, cfg: LeanifyConfig): Promise<Secrets> {
  const env = secretsFromEnv(cfg);
  return {
    anthropicApiKey: (await ctx.secrets.get(ANTHROPIC_SECRET)) || env.anthropicApiKey,
    openaiApiKey: (await ctx.secrets.get(openaiSecret(cfg.openai.preset))) || env.openaiApiKey,
  };
}

type Choice = vscode.QuickPickItem & { provider: ProviderId; preset?: OpenAIPresetId };

function providerChoices(): Choice[] {
  const items: Choice[] = [
    { label: "$(terminal) Claude Code CLI", description: "uses your Claude subscription via the `claude` command", provider: "claude-code" },
    { label: "$(terminal) OpenAI Codex CLI", description: "uses your ChatGPT plan (or API key) via the `codex` command", provider: "codex" },
    { label: "$(terminal) Google Antigravity CLI", description: "uses your Google account via the `agy` command", provider: "antigravity" },
    { label: "$(key) Anthropic API", description: "Claude models with an API key or `ant auth login`", provider: "anthropic" },
  ];
  for (const [id, p] of Object.entries(OPENAI_PRESETS)) {
    items.push({ label: `$(globe) ${p.label}`, description: id === "custom" ? "any server speaking the OpenAI Chat Completions API" : p.needsKey ? "OpenAI-compatible API" : "runs on your own hardware; nothing leaves this machine", provider: "openai", preset: id as OpenAIPresetId });
  }
  return items;
}

/** "Leanify: Choose model provider": provider, model, endpoint and key in one flow. */
export async function setupProvider(ctx: vscode.ExtensionContext): Promise<boolean> {
  const conf = vscode.workspace.getConfiguration("leanify");
  const pick = await vscode.window.showQuickPick(providerChoices(), { title: "Leanify: which model should formalise your mathematics?", ignoreFocusOut: true });
  if (!pick) return false;
  const G = vscode.ConfigurationTarget.Global;

  if (pick.provider === "claude-code") {
    await conf.update("provider", "claude-code", G);
    vscode.window.showInformationMessage("Leanify will use the Claude Code CLI. Make sure `claude` is installed and logged in.");
    return true;
  }

  if (pick.provider === "codex" || pick.provider === "antigravity") {
    const codex = pick.provider === "codex";
    const name = codex ? "Codex CLI" : "Antigravity CLI";
    const cmd = codex ? "codex" : "agy";
    const model = await vscode.window.showInputBox({
      title: `${name} model (optional)`, value: conf.get(`${pick.provider}.model`) || "", ignoreFocusOut: true,
      prompt: codex ? "Leave empty for the CLI's default model, or give a model name for `codex --model`."
        : "Leave empty for the CLI's default model, or give a slug from `agy models`, e.g. gemini-4-neon-high.",
    });
    if (model === undefined) return false;
    await conf.update("provider", pick.provider, G);
    await conf.update(`${pick.provider}.model`, model.trim(), G);
    vscode.window.showInformationMessage(`Leanify will use the ${name}. Make sure \`${cmd}\` is installed and logged in (run it once in a terminal).`);
    return true;
  }

  if (pick.provider === "anthropic") {
    const model = await vscode.window.showInputBox({
      title: "Anthropic model", value: conf.get("anthropic.model") || defaultConfig.anthropic.model, ignoreFocusOut: true,
      prompt: "Model ID, e.g. claude-opus-5-5 (most capable default) or claude-sonnet-5-5 (cheaper)",
    });
    if (model === undefined) return false;
    const key = await vscode.window.showInputBox({
      title: "Anthropic API key (optional)", password: true, ignoreFocusOut: true,
      prompt: "Leave empty to use ANTHROPIC_API_KEY or an `ant auth login` profile. Stored in your OS keychain, never in settings.",
    });
    if (key === undefined) return false;
    if (key.trim()) await ctx.secrets.store(ANTHROPIC_SECRET, key.trim());
    await conf.update("provider", "anthropic", G);
    await conf.update("anthropic.model", model.trim() || defaultConfig.anthropic.model, G);
    vscode.window.showInformationMessage(`Leanify will use the Anthropic API (${model.trim() || defaultConfig.anthropic.model}).`);
    return true;
  }

  const preset = pick.preset!;
  const p = OPENAI_PRESETS[preset];
  let baseUrl = "";
  if (preset === "custom") {
    const u = await vscode.window.showInputBox({
      title: "Base URL of the OpenAI-compatible server", value: conf.get("openai.baseUrl") || "http://localhost:8000/v1", ignoreFocusOut: true,
      prompt: "e.g. http://localhost:8000/v1 for vLLM, http://localhost:1234/v1 for LM Studio",
    });
    if (!u) return false;
    baseUrl = u.trim();
  }
  const model = await vscode.window.showInputBox({
    title: `${p.label} model`, value: conf.get("openai.preset") === preset ? conf.get("openai.model") || "" : "", ignoreFocusOut: true,
    prompt: "The model name exactly as the provider expects it. It must support tool (function) calling; strong reasoning models work best.",
    validateInput: (v) => (v.trim() ? undefined : "required"),
  });
  if (!model) return false;
  if (p.needsKey || preset === "custom") {
    const existing = await ctx.secrets.get(openaiSecret(preset));
    const key = await vscode.window.showInputBox({
      title: `${p.label} API key`, password: true, ignoreFocusOut: true,
      prompt: existing ? "Leave empty to keep the stored key." : `Stored in your OS keychain, never in settings. (Alternatively set ${p.keyEnv}.)`,
    });
    if (key === undefined) return false;
    if (key.trim()) await ctx.secrets.store(openaiSecret(preset), key.trim());
  }
  await conf.update("provider", "openai", G);
  await conf.update("openai.preset", preset, G);
  await conf.update("openai.model", model.trim(), G);
  await conf.update("openai.baseUrl", baseUrl, G);
  vscode.window.showInformationMessage(`Leanify will use ${p.label} (${model.trim()}).`);
  return true;
}

/** "Leanify: Configure Lean": local project or a remote machine over ssh. */
export async function setupLean(): Promise<boolean> {
  const conf = vscode.workspace.getConfiguration("leanify");
  const G = vscode.ConfigurationTarget.Global;
  const mode = await vscode.window.showQuickPick([
    { label: "$(device-desktop) On this computer", description: "a local Lean project with Mathlib", mode: "local" as const },
    { label: "$(remote) On another machine over SSH", description: "key-based ssh to a machine with a Lean+Mathlib project", mode: "ssh" as const },
  ], { title: "Leanify: where should Lean run?", ignoreFocusOut: true });
  if (!mode) return false;

  if (mode.mode === "local") {
    const folder = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, openLabel: "Use this Lean project", title: "Select a Lean project that depends on Mathlib (contains lakefile.toml / lakefile.lean)" });
    if (!folder?.[0]) return false;
    await conf.update("runner.mode", "local", G);
    await conf.update("runner.projectPath", folder[0].fsPath, G);
  } else {
    const host = await vscode.window.showInputBox({ title: "SSH host", value: conf.get("runner.host") || "", prompt: "user@host or an alias from ~/.ssh/config (key-based login, no password prompt)", ignoreFocusOut: true });
    if (!host) return false;
    const proj = await vscode.window.showInputBox({ title: "Lean project path on the remote machine", value: conf.get("runner.projectPath") || "~/mathlib-project", prompt: "A Lean project depending on Mathlib, already built (`lake exe cache get`).", ignoreFocusOut: true });
    if (!proj) return false;
    const pre = await vscode.window.showInputBox({ title: "Shell preamble (optional)", value: conf.get("runner.preamble") || "", prompt: "Commands run before Lean, e.g. `export PATH=$HOME/.elan/bin:$PATH`. Usually empty.", ignoreFocusOut: true });
    if (pre === undefined) return false;
    await conf.update("runner.mode", "ssh", G);
    await conf.update("runner.host", host.trim(), G);
    await conf.update("runner.projectPath", proj.trim(), G);
    await conf.update("runner.preamble", pre.trim(), G);
    if (process.platform === "win32" && conf.get("runner.sshExecutable") === "ssh")
      await conf.update("runner.sshExecutable", "C:\\Windows\\System32\\OpenSSH\\ssh.exe", G);
  }
  const go = await vscode.window.showInformationMessage("Lean settings saved.", "Test Lean connection");
  if (go) await vscode.commands.executeCommand("leanify.testConnection");
  return true;
}

/** "Leanify: Clear stored API keys". */
export async function clearKeys(ctx: vscode.ExtensionContext) {
  await ctx.secrets.delete(ANTHROPIC_SECRET);
  for (const id of Object.keys(OPENAI_PRESETS)) await ctx.secrets.delete(openaiSecret(id));
  vscode.window.showInformationMessage("Leanify: stored API keys removed.");
}
