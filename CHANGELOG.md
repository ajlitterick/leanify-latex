# Changelog

## 0.3.0

- Proofs given later in the paper: `\begin{proof}[Proof of Theorem~\ref{thm:main}]` is attached to the
  theorem it names, wherever it is, and the theorem is checked against it, with the preliminary results
  in between available. Proofs that cannot be attributed are reported rather than guessed.
- No circular reasoning: a proof is never offered results that rely on it, or theorems proved after it.
- Blueprint: a dependency graph of the paper's results coloured by Lean status, with "fully certified"
  (certified, and so is everything it relies on), one-click checks of what is missing, and HTML / DOT
  export. Also `leanify blueprint` on the command line.
- Cache: results survive edits elsewhere in the file and inserted lines, reappear when the file is
  reopened, and are marked out of date when a result they used changes. Certificates are reused
  whichever model found them. Older cache entries are ignored.
- "Re-check" now ignores the cache.

## 0.2.0

- Model providers: Claude Code CLI, the Anthropic API, and OpenAI-compatible APIs (OpenAI, OpenRouter,
  Gemini, DeepSeek, Mistral, Ollama, custom). API keys are kept in the OS keychain.
- Setup commands and a Get Started walkthrough.

## 0.1.0

- First version: check the result at the cursor in Lean 4 + Mathlib, locally or over SSH.
