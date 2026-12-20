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

export const PROVIDER_IDS = ["claude-code", "codex", "antigravity", "anthropic", "openai"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];
export const isProviderId = (v: unknown): v is ProviderId => (PROVIDER_IDS as readonly unknown[]).includes(v);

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

/** OpenAI Codex CLI (`codex exec`), signed in with ChatGPT or an API key. */
export interface CodexConfig {
  executable: string;
  model: string;              // "" = CLI default
  reasoningEffort: string;    // "" = CLI default
}

/** Google Antigravity CLI (`agy`). */
export interface AntigravityConfig {
  executable: string;
  model: string;              // a slug from `agy models`; "" = CLI default
  effort: string;             // "" = the model's default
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

/**
 * A Lean library of the author's own (definitions and theory not in Mathlib) that submissions may
 * import. It must be built in the runner's Lean project (a `require` in its lakefile, or the project
 * itself), so that `import <module>` works there.
 */
export interface LibraryConfig {
  imports: string[];          // modules (and their submodules) a submission may import, e.g. ["CompleteReducibility"]
  summaryFile: string;        // markdown summary of the library sent to the model ("" = none); see `leanify library-summary`
  sourceDirs: string[];       // folders with the library's .lean sources, indexed for the `library_search` tool ([] = no search)
}

export interface LeanifyConfig {
  runner: RunnerConfig;
  library: LibraryConfig;
  agent: AgentConfig;
  claudeCode: ClaudeCodeConfig;
  codex: CodexConfig;
  antigravity: AntigravityConfig;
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
  lmstudio: { label: "LM Studio (local)", baseUrl: "http://localhost:1234/v1", keyEnv: "LMSTUDIO_API_KEY", needsKey: false },
  llamacpp: { label: "llama.cpp server (local)", baseUrl: "http://localhost:8080/v1", keyEnv: "LLAMACPP_API_KEY", needsKey: false },
  vllm: { label: "vLLM (local)", baseUrl: "http://localhost:8000/v1", keyEnv: "VLLM_API_KEY", needsKey: false },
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
  library: { imports: [], summaryFile: "", sourceDirs: [] },
  agent: { provider: "claude-code", timeoutMinutes: 30, maxTurns: 60 },
  claudeCode: { executable: "claude", model: "", maxBudgetUsd: 0 },
  codex: { executable: "codex", model: "", reasoningEffort: "" },
  antigravity: { executable: "agy", model: "", effort: "" },
  anthropic: { model: "claude-opus-5-5", effort: "high", baseUrl: "", refusalFallback: true },
  openai: { preset: "openai", baseUrl: "", model: "", reasoningEffort: "", maxTokens: 0 },
  explore: false,
  probeUnusedHypotheses: true,
};

const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strOr = (v: unknown, d: string) => (typeof v === "string" ? v : d);
const numOr = (v: unknown, d: number) => (typeof v === "number" && Number.isFinite(v) ? v : d);
const boolOr = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
const strArrOr = (v: unknown, d: string[]) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? v : d);

/** Deep-merge a partial config (e.g. from a JSON file) over the defaults, validating field types. */
export function mergeConfig(partial: unknown): LeanifyConfig {
  const p = isPlainObj(partial) ? partial : {};
  const r = isPlainObj(p.runner) ? p.runner : {};
  const lib = isPlainObj(p.library) ? p.library : {};
  const a = isPlainObj(p.agent) ? p.agent : {};
  const cc = isPlainObj(p.claudeCode) ? p.claudeCode : {};
  const cx = isPlainObj(p.codex) ? p.codex : {};
  const ag = isPlainObj(p.antigravity) ? p.antigravity : {};
  const an = isPlainObj(p.anthropic) ? p.anthropic : {};
  const oa = isPlainObj(p.openai) ? p.openai : {};
  const d = defaultConfig;
  const mode = r.mode === "ssh" || r.mode === "local" ? r.mode : d.runner.mode;
  const provider: ProviderId = isProviderId(a.provider) ? a.provider : d.agent.provider;
  const effort: Effort = an.effort === "low" || an.effort === "medium" || an.effort === "high" || an.effort === "xhigh" || an.effort === "max" ? an.effort : d.anthropic.effort;
  const preset: OpenAIPresetId = typeof oa.preset === "string" && oa.preset in OPENAI_PRESETS ? (oa.preset as OpenAIPresetId) : d.openai.preset;
  return {
    runner: {
      mode,
      projectPath: strOr(r.projectPath, d.runner.projectPath),
      subdir: strOr(r.subdir, d.runner.subdir),
      preamble: strOr(r.preamble, d.runner.preamble),
      warmCommand: strOr(r.warmCommand, d.runner.warmCommand),
      sshExecutable: strOr(r.sshExecutable, d.runner.sshExecutable),
      host: strOr(r.host, d.runner.host),
      sshOptions: strArrOr(r.sshOptions, d.runner.sshOptions),
      lakeExecutable: strOr(r.lakeExecutable, d.runner.lakeExecutable),
      timeoutSeconds: Math.max(1, numOr(r.timeoutSeconds, d.runner.timeoutSeconds)),
      keepFiles: boolOr(r.keepFiles, d.runner.keepFiles),
    },
    library: {
      imports: strArrOr(lib.imports, d.library.imports).map((m) => m.trim()).filter(Boolean),
      summaryFile: strOr(lib.summaryFile, d.library.summaryFile),
      sourceDirs: strArrOr(lib.sourceDirs, d.library.sourceDirs).map((x) => x.trim()).filter(Boolean),
    },
    agent: {
      provider,
      timeoutMinutes: Math.max(0.1, numOr(a.timeoutMinutes, d.agent.timeoutMinutes)),
      maxTurns: Math.max(1, Math.trunc(numOr(a.maxTurns, d.agent.maxTurns))),
    },
    claudeCode: {
      executable: strOr(cc.executable, d.claudeCode.executable),
      model: strOr(cc.model, d.claudeCode.model),
      maxBudgetUsd: Math.max(0, numOr(cc.maxBudgetUsd, d.claudeCode.maxBudgetUsd)),
    },
    codex: {
      executable: strOr(cx.executable, d.codex.executable) || d.codex.executable,
      model: strOr(cx.model, d.codex.model),
      reasoningEffort: strOr(cx.reasoningEffort, d.codex.reasoningEffort),
    },
    antigravity: {
      executable: strOr(ag.executable, d.antigravity.executable) || d.antigravity.executable,
      model: strOr(ag.model, d.antigravity.model),
      effort: strOr(ag.effort, d.antigravity.effort),
    },
    anthropic: {
      model: strOr(an.model, d.anthropic.model) || d.anthropic.model,
      effort,
      baseUrl: strOr(an.baseUrl, d.anthropic.baseUrl),
      refusalFallback: boolOr(an.refusalFallback, d.anthropic.refusalFallback),
    },
    openai: {
      preset,
      baseUrl: strOr(oa.baseUrl, d.openai.baseUrl),
      model: strOr(oa.model, d.openai.model),
      reasoningEffort: strOr(oa.reasoningEffort, d.openai.reasoningEffort),
      maxTokens: Math.max(0, Math.trunc(numOr(oa.maxTokens, d.openai.maxTokens))),
    },
    explore: boolOr(p.explore, d.explore),
    probeUnusedHypotheses: boolOr(p.probeUnusedHypotheses, d.probeUnusedHypotheses),
  };
}

/** Human-readable "provider / model" for logs, result metadata and the cache key. */
export function describeAgent(c: LeanifyConfig): string {
  switch (c.agent.provider) {
    case "claude-code": return `Claude Code CLI${c.claudeCode.model ? ` (${c.claudeCode.model})` : ""}`;
    case "codex": return `Codex CLI${c.codex.model ? ` (${c.codex.model}${c.codex.reasoningEffort ? `, effort ${c.codex.reasoningEffort}` : ""})` : ""}`;
    case "antigravity": return `Antigravity CLI${c.antigravity.model ? ` (${c.antigravity.model})` : ""}`;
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

export interface ConfigProblem {
  area: "runner" | "provider";
  message: string;
}

/** A configuration problem that should stop a check before it starts, or undefined. */
export function configProblem(c: LeanifyConfig, s: Secrets): ConfigProblem | undefined {
  if (!c.runner.projectPath) return { area: "runner", message: "Set `leanify.runner.projectPath` to a Lean project that depends on Mathlib." };
  if (c.runner.mode === "ssh" && !c.runner.host) return { area: "runner", message: "Set `leanify.runner.host` for ssh mode." };
  const badImport = c.library.imports.map(libraryImportProblem).find(Boolean);
  if (badImport) return { area: "runner", message: badImport };
  if (c.agent.provider === "openai") {
    const preset = OPENAI_PRESETS[c.openai.preset];
    if (!preset) return { area: "provider", message: `Unknown leanify.openai.preset "${c.openai.preset}".` };
    if (!c.openai.model) return { area: "provider", message: "Set `leanify.openai.model` (the model name your provider uses)." };
    if (!(c.openai.baseUrl || preset.baseUrl)) return { area: "provider", message: "Set `leanify.openai.baseUrl` for a custom OpenAI-compatible server." };
    if (preset.needsKey && !s.openaiApiKey) return { area: "provider", message: `No API key for ${preset.label}. Run "Leanify: Choose model provider" (or set ${preset.keyEnv}).` };
  }
  return undefined;
}

/** Lean module names, as written after `import`. */
const MODULE_NAME = /^[A-Za-z_][\w']*(\.[A-Za-z_][\w']*)*$/;

/**
 * Why a `library.imports` entry is unusable, or undefined. Leanify compiles its own files as top-level
 * modules named `J<date>_...` and `Leanify...`; an entry covering those would let a submission import
 * another of Leanify's files, so they are refused.
 */
export function libraryImportProblem(m: string): string | undefined {
  if (!MODULE_NAME.test(m)) return `leanify.library.imports: "${m}" is not a Lean module name.`;
  if (/^(J\d|Leanify)/.test(m)) return `leanify.library.imports: "${m}" is reserved for Leanify's own files.`;
  return undefined;
}
