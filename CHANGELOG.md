# Changelog

## Unreleased

- Your own Lean library: `leanify.library.imports` lists modules (with their submodules) that the model
  may import besides Mathlib, for definitions and theory your papers build on. `leanify.library.summaryFile`
  points to a Markdown summary of the library that is sent with each check; `leanify library-summary`
  generates one from the library's source (`--brief`, `--no-theorems`, `--roots`). *Test Lean connection*
  checks that the library imports. Certificates still need only the standard axioms, so a library
  theorem that depends on `sorry` cannot be used in a certified proof.
- New providers: the **OpenAI Codex CLI** (`leanify.provider: codex`, uses your ChatGPT plan) and the
  **Google Antigravity CLI** (`antigravity`, the `agy` command, uses your Google account). Like the
  Claude Code CLI, each runs headless with its own tools locked down and only `lean_check` and `submit`
  available.
- Local models: `lmstudio`, `llamacpp` and `vllm` join `ollama` as named presets in the provider picker.
- Renamed to avoid confusion with an unrelated project called Leanify: the package and repository are
  now `leanify-latex`, and the Marketplace name is "Leanify: check LaTeX theorems in Lean". Commands and
  settings keep the `leanify` prefix.
- The command line rejects an unknown `--provider` or `--preset` instead of ignoring it.

## 0.4.0

- The running text of the paper is sent with each check: the paragraphs just before the result, and
  earlier paragraphs that introduce notation in passing ("we write ... if ..."), within a size budget.
  The model is told that the paper's own definitions override standard usage, and to be careful
  before calling a statement false when the notation could be read another way.
- Author notes: `% leanify: ...` comments explain notation or intent, for one result or (in the
  preamble, or as `% leanify(all):`) for the whole paper. "This is wrong…" in the result panel, and a
  "Wrong?" link on failed results, write a note and re-check.
- Disputes: `% leanify-disputed: ...` marks a verdict you believe is wrong; it is shown as disputed,
  never certified, in the editor and the blueprint.
- Results are marked out of date when their notes or the notation defined in the text change.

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
