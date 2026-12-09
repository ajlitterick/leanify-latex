// Plain configuration objects shared by the extension, the CLI and the MCP server
// (the latter two must not import `vscode`). API keys are deliberately NOT part of this:
// parts of the config are written to job files on disk. Keys travel separately (Secrets).

export interface RunnerConfig {
  mode: "ssh" | "local";
  projectPath: string;
  subdir: string;
  preamble: string;
  warmCommand: string;
  sshExecutable: string;
  host: string;
  sshOptions: string[];
  lakeExecutable: string;
  timeoutSeconds: number;
  keepFiles: boolean;
}

export type ProviderId = "claude-code" | "anthropic" | "openai";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface AgentConfig {
  provider: ProviderId;
  timeoutMinutes: number;     // wall-clock limit for one agent run
  maxTurns: number;           // model round-trips per run (API providers)
}

export interface ClaudeCodeConfig {
  executable: string;
  model: string;              // "" = CLI default
  maxBudgetUsd: number;
}

export interface AnthropicConfig {
  model: string;
  effort: Effort;
  baseUrl: string;            // "" = official API; set for a gateway/proxy
  refusalFallback: boolean;   // server-side fallback on safety refusals (official API only)
}

export interface OpenAIConfig {
  preset: OpenAIPresetId;
  baseUrl: string;            // overrides the preset's URL when non-empty
  model: string;
  reasoningEffort: string;    // "" = don't send
  maxTokens: number;          // 0 = don't send
}

export interface LeanifyConfig {
  runner: RunnerConfig;
  agent: AgentConfig;
  claudeCode: ClaudeCodeConfig;
  anthropic: AnthropicConfig;
  openai: OpenAIConfig;
  explore: boolean;
  probeUnusedHypotheses: boolean;
}

/** OpenAI-compatible endpoints. `keyEnv` is where the CLI looks for a key. */
export const OPENAI_PRESETS = {
  openai: { label: "OpenAI", baseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY", needsKey: true },
  openrouter: { label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY", needsKey: true },
  gemini: { label: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/", keyEnv: "GEMINI_API_KEY", needsKey: true },
  deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", keyEnv: "DEEPSEEK_API_KEY", needsKey: true },
  mistral: { label: "Mistral", baseUrl: "https://api.mistral.ai/v1", keyEnv: "MISTRAL_API_KEY", needsKey: true },
  ollama: { label: "Ollama (local)", baseUrl: "http://localhost:11434/v1", keyEnv: "OLLAMA_API_KEY", needsKey: false },
  custom: { label: "Custom OpenAI-compatible server", baseUrl: "", keyEnv: "OPENAI_API_KEY", needsKey: false },
} as const;
export type OpenAIPresetId = keyof typeof OPENAI_PRESETS;

/** API keys, resolved by the caller (VS Code SecretStorage, or environment variables in the CLI). */
export interface Secrets {
  anthropicApiKey?: string;
  openaiApiKey?: string;
}

export const defaultRunner: RunnerConfig = {
  mode: "local",
  projectPath: "",
  subdir: "Leanify",
  preamble: "",
  warmCommand: "",
  sshExecutable: "ssh",
  host: "",
  sshOptions: ["-o", "BatchMode=yes", "-o", "ConnectTimeout=30", "-o", "ServerAliveInterval=30"],
  lakeExecutable: "lake",
  timeoutSeconds: 600,
  keepFiles: false,
};

export const defaultConfig: LeanifyConfig = {
  runner: defaultRunner,
  agent: { provider: "claude-code", timeoutMinutes: 30, maxTurns: 60 },
  claudeCode: { executable: "claude", model: "", maxBudgetUsd: 0 },
  anthropic: { model: "claude-opus-5-5", effort: "high", baseUrl: "", refusalFallback: true },
  openai: { preset: "openai", baseUrl: "", model: "", reasoningEffort: "", maxTokens: 0 },
  explore: false,
  probeUnusedHypotheses: true,
};

/** Deep-merge a partial config (e.g. from a JSON file) over the defaults. */
export function mergeConfig(partial: any): LeanifyConfig {
  const p = partial ?? {};
  return {
    runner: { ...defaultConfig.runner, ...(p.runner ?? {}) },
    agent: { ...defaultConfig.agent, ...(p.agent ?? {}) },
    claudeCode: { ...defaultConfig.claudeCode, ...(p.claudeCode ?? {}) },
    anthropic: { ...defaultConfig.anthropic, ...(p.anthropic ?? {}) },
    openai: { ...defaultConfig.openai, ...(p.openai ?? {}) },
    explore: p.explore ?? defaultConfig.explore,
    probeUnusedHypotheses: p.probeUnusedHypotheses ?? defaultConfig.probeUnusedHypotheses,
  };
}

/** Human-readable "provider / model" for logs, result metadata and the cache key. */
export function describeAgent(c: LeanifyConfig): string {
  switch (c.agent.provider) {
    case "claude-code": return `Claude Code CLI${c.claudeCode.model ? ` (${c.claudeCode.model})` : ""}`;
    case "anthropic": return `Anthropic API (${c.anthropic.model}, effort ${c.anthropic.effort})`;
    case "openai": return `${OPENAI_PRESETS[c.openai.preset]?.label ?? c.openai.preset} (${c.openai.model || "no model set"})`;
  }
}

/** Keys from environment variables (CLI, and fallback for the extension). */
export function secretsFromEnv(c: LeanifyConfig, env: NodeJS.ProcessEnv = process.env): Secrets {
  const preset = OPENAI_PRESETS[c.openai.preset];
  return {
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    openaiApiKey: (preset && env[preset.keyEnv]) || undefined,
  };
}

/** A configuration problem that should stop a check before it starts, or undefined. */
export function configProblem(c: LeanifyConfig, s: Secrets): string | undefined {
  if (!c.runner.projectPath) return "Set `leanify.runner.projectPath` to a Lean project that depends on Mathlib.";
  if (c.runner.mode === "ssh" && !c.runner.host) return "Set `leanify.runner.host` for ssh mode.";
  if (c.agent.provider === "openai") {
    const preset = OPENAI_PRESETS[c.openai.preset];
    if (!preset) return `Unknown leanify.openai.preset "${c.openai.preset}".`;
    if (!c.openai.model) return "Set `leanify.openai.model` (the model name your provider uses).";
    if (!(c.openai.baseUrl || preset.baseUrl)) return "Set `leanify.openai.baseUrl` for a custom OpenAI-compatible server.";
    if (preset.needsKey && !s.openaiApiKey) return `No API key for ${preset.label}. Run "Leanify: Choose model provider" (or set ${preset.keyEnv}).`;
  }
  return undefined;
}
