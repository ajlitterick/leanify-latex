# Changelog

## 0.5.3

- **Cited theorems are `sorry`'d, not re-proved.** A run on a lemma whose proof quotes two structure theorems
  from a book wrote 2,443 lines of Lean proving them (Kolchin, weight-space decompositions), ran into the time
  limit and submitted nothing. Step 5 of the system prompt now says: never formalise the proof of a cited
  theorem; state the fact the paper uses as a `have` with `sorry` at once, report `cited_literature`, and spend
  the effort on the author's own argument.
- **Stuck and time rules.** Step 4 now says to `sorry` a step that failed three compiles in a row, to keep the
  file short, and to submit a partial result by about two thirds of the time limit.
- **The task states the time limit.** `leanify.agent.timeoutMinutes` (default 30) is written into the task, so
  the model knows when the run will be stopped and that unsubmitted work is lost.
- **`lean_check` warns about very long files.** Above 400 lines the result ends with a note saying that
  rewriting a file this long takes minutes each turn, and what to do instead (stub what is done; `sorry` what
  the paper only cites). Gemini has no edit tool and rewrites the whole file every turn; in that run 1,335 of
  the 1,804 seconds went on generating text and only 242 on Lean.

## 0.5.2

- **Prompt: build the Lean file one piece at a time.** Step 4 of the system prompt now tells the model to
  start from a skeleton (definitions and every auxiliary lemma stated, each proved by `sorry`) that compiles,
  then replace the `sorry`s one lemma at a time, earliest first, checking only the piece it is working on;
  to fix the first error first; and to compile the complete file once before `submit`. A run on 21 December
  sent 30-107 KB files with 50-130 errors per check, most of them knock-on effects of the first.

## 0.5.1

- **Fix: `lean_check` output is now size-bounded.** The tool capped the number of messages (40) but not their
  size, and Lean's "unsolved goals" / "type mismatch" errors print the whole local context. A check with dozens
  of errors came to 10 KB or more, and agent hosts such as Antigravity replace a result that large by a
  "truncated, see output.txt" stub that the sandboxed agent cannot open, so it received no usable errors.
  `formatDiagnosticsBudget` keeps the text within about 5000 characters: errors first, then info, then
  warnings; each message clipped to 600 characters; printed in source order; a closing line counts what was
  left out and says to fix the earliest errors first. The refusal message of `submit` and the static-check
  notes are bounded the same way.

## 0.5.0

- **Fix: every `submit` over ssh was rejected with an empty reason.** The remote verification script had a
  bash syntax error (`LEAN_PATH=... if ...`) that aborted it right after the first compile, and its
  `__LEANIFY_SUB_RC=$rc1__` marker expanded to nothing (`$rc1__` is a variable name). The script is now
  built by `harnessScript()` and `test/runner.test.ts` runs it under real bash with stub `lake`/`timeout`.
  The bug shipped in the build of 9 December that first contained the isolated harness; builds before it
  verified in the submission's own file and were not affected.
- **Windows and Unix.** A bare `ssh` now means the Windows OpenSSH client on Windows (the one that sees the
  Windows ssh-agent), for the CLI and hand-written configs as well as the VS Code setup command. Programs
  are looked up on PATH with PATHEXT before they are started, and a missing program, or a `.cmd`/`.bat`
  shim that Node cannot run, now says which setting to change instead of `spawn agy ENOENT` or an empty
  rejection. `leanify share --zip` falls back to Windows' own `tar.exe` when there is no `zip`. `~\x.md`
  is expanded in `leanify.library.summaryFile`.

- **Run-to-run stability.** Three changes so that re-checking a result does not depend on the luck of one run:
  - *Best partial attempt as head start.* Previously only a certificate was offered to the next check, and
    the cache kept the newest verdict, so a later, less lucky run lost the steps an earlier run had proved.
    The best attempt that compiled with `sorry` left is now kept per result (`.leanify/cache/partials/`)
    and offered as a head start, with where it stopped, when no certificate exists. The result records
    `headStartKind`.
  - *Frozen statements.* `leanify freeze FILE.tex LABEL` stores the Lean statement and definitions of the
    last check (or `--from-job DIR`); later checks must use them verbatim, enforced at `submit` before
    compiling, until the LaTeX statement changes. `leanify unfreeze` drops one. The result records
    `frozenStatement`.
  - *Search ranks by words matched.* `library_search` no longer requires every query word: complete matches
    come first, then declarations matching at least half of the words, marked with the words they lack.
    Filler words (`of`, `the`, ...) and one-character symbols are ignored. Queries are logged in the job's
    `searches.jsonl`.

- **`library_search` tool.** With the new setting `leanify.library.sourceDirs`, the model gets a third
  tool that searches every public declaration of the configured library modules by name, signature and
  docstring (an index built from the sources at each check). The summary file no longer has to list a
  large library: before, anything cut to fit the 120,000-character limit was invisible to the model, which
  then reported notions the library has (good primes, conjugacy of maximal tori) as missing. New CLI
  command `leanify library-search DIR QUERY` shows what the tool returns.

- `leanify share` now makes the shared `lean/` folder a Lake project (`lakefile.toml`, `lean-toolchain`)
  pinned to the versions in `--check-project`: the library from `--library-url` at the checked-out
  commit, or Mathlib at the project's version. The README gives the steps to build and open it in VS
  Code, and describes the new statuses. `--no-lake-project` turns this off.
- **Blueprint statuses for outside dependencies.** Two new problem kinds, `cited_literature` and
  `computation`, and three new blueprint statuses: *resting on cited literature*, *resting on a computer
  calculation* and *beyond Mathlib and the library* (from `missing_mathlib`). "Problem found" now means
  a gap or error in the written argument. Results checked before this change keep their old kind, so
  recheck them to relabel.
- **Head start for rechecks.** When a previously certified result is out of date or its text changed,
  the last certified Lean proof of it is offered to the model as a starting point (verified from
  scratch as usual; recorded as `headStartFrom` in the result). Rechecks after edits are cheaper and no
  longer lose a working proof route to a less lucky run. `leanify check --no-head-start` turns it off.
- Hypothesis, assumption, condition, setting and standing-hypothesis environments are now context, like
  definitions, instead of results to check. Previously `\begin{hypothesis}We say $G$ satisfies ... if
  ...\end{hypothesis}` was sent to the model as something to prove.
- `leanify share paper.tex --out DIR [--zip out.zip]`: a folder for coauthors who do not use Leanify,
  with the blueprint, one Lean file per checked result (with a plain-mathematics header: status,
  assumed results, back-translation, formalisation notes, hypotheses), an index and a README.
  `--rename-import FROM=TO` rewrites imports; `--check-project DIR` compiles every file there first.
- The blueprint page now prints the whole dependency graph (scaled to the page), not just the part
  visible in its scrolling window, and starts the results table on a new page.
- **Fix: stand-in statements were certified.** When the model reported a result as unformalisable but
  submitted a placeholder `leanify_main` (e.g. `True`, or one step of the proof) that compiled without
  `sorry`, the verdict was upgraded to certified. Such submissions are now unformalisable, and results
  cached this way by earlier versions are read back as unformalisable. A modest `step_failed` /
  `statement_only` claim with a complete proof of a faithful statement is still upgraded.
- **Fix: axiom lists that Lean wraps over several lines** (`[propext,\n Classical.choice, ...]`, common
  once several earlier results are cited) were not read, so a valid proof was rejected with "could not
  read the axioms of leanify_main".
- Tables, figures and displayed equations that a result or its proof cites (`\ref`, `\eqref`, ...) are
  sent with the check, so "the subgroups are as in Table~\ref{...}" can be formalised. They count as
  part of the result's meaning: editing a cited table marks the result out of date.
- A result stated without a proof environment may cite what the paragraph directly before it cites
  (e.g. "Theorem~\ref{x} allows ... the results are as follows."), including a theorem whose proof
  comes later in the paper.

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
