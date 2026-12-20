# Leanify

**Check in Lean** for LaTeX. Put the cursor in a `theorem`, `lemma`, `proposition`, `corollary` or
`claim` in a `.tex` file, or in its proof, and click **Check in Lean**. Leanify will:

- formalise the statement **and your proof** in Lean 4 + Mathlib, following your argument step by step;
- return a **certificate**: a Lean proof with no `sorry` and only the standard axioms (`propext`,
  `Classical.choice`, `Quot.sound`), checked independently by Leanify, **or**
- point at the **first line of your proof that fails**, saying what kind of problem it is: a false step,
  a gap, an unjustified step, a step resting on cited literature or on a computer calculation, or
  Mathlib not having the needed results yet; or prove the statement
  **false** with a counterexample checked in Lean;
- recompile without each hypothesis to find the ones your proof **never needs**;
- optionally (`leanify.explore`) look for **stronger versions**, such as weaker hypotheses or a
  stronger conclusion. Each one is proved in Lean before it is marked as verified.

Leanify works with **any capable model**: Claude (through the Claude Code CLI or the Anthropic API),
OpenAI (through the Codex CLI or the API), Google Gemini (through the Antigravity CLI or the API),
OpenRouter, DeepSeek, Mistral, or a model on your own hardware (Ollama, LM Studio, llama.cpp, vLLM, or
any OpenAI-compatible server). **Lean** can run on this computer or on another machine
over SSH.

## Getting started

1. **Choose a model:** run *Leanify: Choose model provider* from the Command Palette. API keys are stored in
   your operating system's keychain (VS Code Secret Storage), never in settings files.
2. **Tell Leanify where Lean runs:** run *Leanify: Configure Lean*. You need a Lean 4 project that depends on
   Mathlib. If you don't have one:
   ```
   lake new mathproject math && cd mathproject && lake exe cache get
   ```
3. Run *Leanify: Test Lean connection*.
4. Open a `.tex` file and click **Check in Lean** above a result (or press `Ctrl+Alt+L` inside it).

A guided version of these steps is in *Help → Get Started → Get started with Leanify*.

## Model providers

| `leanify.provider` | Sign-in | Notes |
|---|---|---|
| `claude-code` | the `claude` CLI, logged in | uses your Claude plan; nothing to configure in Leanify |
| `codex` | the OpenAI `codex` CLI, logged in | uses your ChatGPT plan; optional `leanify.codex.model`, `.reasoningEffort` |
| `antigravity` | Google's `agy` CLI, logged in | uses your Google account; optional `leanify.antigravity.model` (a slug from `agy models`), `.effort` |
| `anthropic` | an API key, `ANTHROPIC_API_KEY`, or `ant auth login` | `leanify.anthropic.model` (default `claude-opus-5-5`), `.effort` |
| `openai` + `leanify.openai.preset` | a provider API key | presets: `openai`, `openrouter`, `gemini`, `deepseek`, `mistral` |
| `openai` + a local preset | none | presets: `ollama`, `lmstudio`, `llamacpp`, `vllm` (default ports), or `custom` (set `leanify.openai.baseUrl`) |

For the `openai` provider, set `leanify.openai.model` to the model name your provider uses. The model
**must support tool (function) calling**. Strong reasoning models do much better: formalising real
mathematics is hard, and small local models will often end with "could not formalise".

**Soundness does not depend on the model.** A weaker model certifies fewer results; it cannot certify a
wrong proof, because the verdict comes from Lean (see below). The one thing no model choice fixes is
**whether the Lean statement says what you meant**, so always read the side-by-side panel.

### What is sent to the provider

The theorem being checked, its proof, the statements of earlier results and definitions in the same file,
the running text just before the result (plus earlier paragraphs that introduce notation), any `% leanify:`
notes that apply to it, the macros from your preamble, and the summary of your Lean library if you set
`leanify.library.summaryFile`. Leanify sends nothing else from your disk. Lean's compiler messages
on the model's own attempts go back to the model. If your work is confidential, use a local model or
check your provider's data policy.

## How it works

```
.tex ─► parse result + proof + context ─► model (any provider)
                                            │  tools: ONLY lean_check and submit
                                            ▼
                              Lean runner: `lake env lean --json`, locally or over ssh
◄── verdict, recomputed by Leanify from Lean's own output (the model's claims are never trusted)
```

- **The model has exactly two tools.** `lean_check` compiles a Lean file. `submit` hands in the result.
  It cannot read or write your files or run commands. The agent CLIs are locked down to match: Claude
  Code runs with all built-in tools disabled; Codex runs with its command, file-editing, web and
  sub-agent tools switched off, in a read-only sandbox, ignoring your own `config.toml`; Antigravity
  runs with deny rules for every command, file and URL, for that run only. (Antigravity's built-in web
  search cannot be switched off, so the model may search the web; it still cannot touch your disk.)
- **Trust boundary.** On `submit`, Leanify recompiles the code and runs `#print axioms leanify_main`.
  Only Lean's answer can produce *certified* or *refuted*. The code is also scanned for ways to fake a
  proof: extra `axiom`s, `native_decide`, `implemented_by`, metaprogramming, `#exit`, and non-Mathlib
  imports (other than your own library, if you configure one). A claim that doesn't match Lean's output is sent back to the model to fix. If the model keeps
  insisting, its claim is downgraded.
- **Other results** of the paper may be used as axioms in `Leanify.Context`, named after their
  `\label`s. The verdict says which ones were used (for example "certified, assuming 1 other result").
  Their Lean statements are shown so you can check them too. A result becomes **fully certified** once
  everything it assumed is fully certified as well (see the blueprint below).
- **Proofs given later.** A proof titled `[Proof of Theorem~\ref{thm:main}]` (or `\cref`, `\autoref`)
  belongs to that theorem wherever it appears, so a theorem stated in the introduction and proved in
  Section 5 is checked against its real proof. A title such as "Proof of the Main Theorem" also works when
  it matches the theorem's `[title]`. Otherwise a proof belongs to the result just before it, and Leanify
  refuses to guess when that result already has a proof.
- **No circular reasoning.** The proof may use results stated before it (for a proof given later, that
  includes the preliminary lemmas in between) and anything it cites. It is never offered results that
  cite it, directly or indirectly, nor, before its proof appears, a theorem whose proof comes later (or
  anything relying on that theorem).

## Lean settings

| Setting | Meaning |
|---|---|
| `leanify.runner.mode` | `local` or `ssh` |
| `leanify.runner.projectPath` | the Lean + Mathlib project (a remote path in ssh mode; `~` allowed) |
| `leanify.runner.subdir` | the folder inside the project where Leanify writes temporary `.lean` files (deleted after each compile) |
| `leanify.runner.host` | ssh host or alias (key-based login: no password prompt) |
| `leanify.runner.sshExecutable` | the ssh binary (on Windows: `C:\Windows\System32\OpenSSH\ssh.exe`) |
| `leanify.runner.preamble` | shell commands run before Lean in the project, e.g. to put `elan` on `PATH` |
| `leanify.runner.warmCommand` | optional command run before each compile (e.g. a Mathlib cache warmer) |
| `leanify.runner.timeoutSeconds` | time limit for one compile |
| `leanify.library.imports` | modules of your own Lean library the model may import (see below) |
| `leanify.library.summaryFile` | a Markdown summary of that library, sent with each check |
| `leanify.library.sourceDirs` | folders with the library's sources, searched by the model's `library_search` tool |

## Your own Lean library

If your papers build on a Lean library of your own (definitions and theory not in Mathlib), Leanify can
let the model import it:

1. Build the library in the Lean project of `leanify.runner.projectPath`: either the library's own Lake
   project, or a project that `require`s it in its lakefile. Run `lake build` there.
2. Set `leanify.library.imports` to its root module(s), e.g. `["CompleteReducibility"]`. Submodules are
   included. Anything else outside Mathlib is still refused.
3. Tell the model what the library contains. It cannot read your files, so write or generate a Markdown
   summary and set `leanify.library.summaryFile` to it (relative paths start from the `.tex` file's folder):
   ```
   node dist/cli.js library-summary path/to/library --roots CompleteReducibility --brief --out lean-library.md
   ```
   This lists each module's description, `open` and `variable` lines, and its public definitions,
   structures and instances with their docstrings. Theorems are listed in full, by name only (`--brief`) or
   not at all (`--no-theorems`). At most 120,000 characters (about 30,000 tokens) are sent with each check,
   so for a large library pick the relevant modules with `--roots`, or edit the file by hand: a few lines
   on conventions and pitfalls help the model more than a long list of lemmas.
4. For a library too large to summarise, also set `leanify.library.sourceDirs` to the folder(s) holding its
   sources (the folder whose subfolders match the module names, e.g. the repository root). The model then
   gets a third tool, `library_search`, which searches every public declaration of the modules in
   `leanify.library.imports` by name, signature and docstring, and is told to search before concluding that
   the library lacks something. Declarations matching every word of a query come first, then those matching
   at least half of the words (marked with the words they lack), so one stray word does not hide a lemma.
   Every query is logged in the job's `searches.jsonl`: queries that find nothing point at gaps. The summary can then be short: conventions, the main results the paper
   needs, and anything a search would not find. The index is rebuilt from the sources at each check, and
   you can try a query yourself:
   ```
   node dist/cli.js library-search path/to/library good char --roots CompleteReducibility
   ```
5. Run *Leanify: Test Lean connection*, which also checks that the library imports.

Put these settings in the workspace settings of the papers that use the library. The model is told to use
the library's definitions when they agree with the paper's. Library theorems are ordinary proved results,
so a certificate still means "only the standard axioms". If a library theorem depends on `sorry`, a proof
using it is not certified. Cached certificates are not invalidated when the library changes: use
**Re-check** after changing a definition the paper relies on.

Mathlib needs several GB of RAM to load. A desktop or server reached over SSH is often nicer than
compiling on a laptop. SSH mode needs no scp or shared drive: each file travels over the ssh session itself.

## Using it

- A CodeLens above each result (and above a proof given later): **Check in Lean**. Afterwards it shows
  the verdict (click for details) and **Re-check**, which ignores the cache.
- Problems panel: the first failing step, redundant hypotheses, and verified strengthenings.
- Gutter icons: green means fully certified; amber means certified assuming unchecked results, out of
  date, or a problem; red means false or could not be formalised.
- **The blueprint separates gaps from outside dependencies.** "Problem found" is kept for a gap or error
  in your argument. A proof that stops only because a step rests on a result cited from the literature,
  on a computer calculation (Magma, GAP, ...), or on material Mathlib and your library lack is shown as
  *resting on cited literature*, *resting on a computer calculation* or *beyond Mathlib and the library*.
- **Definitions are never checked.** Environments named or headed definition, notation, convention,
  setting, hypothesis, assumption or condition (e.g. `\newtheorem{hypothesis}{Hypothesis}`) are
  context: they are shown to the model when a result cites them, and appear in the blueprint as
  definitions. Every other theorem-like environment is a result to check.
- **When Leanify gets it wrong.** Leanify sees the result and its proof, the macros, definition
  environments, the other results, and the running text just before the result (plus earlier
  paragraphs that look like they define notation, such as "we write $a \prec b$ if ..."). If it still
  misreads something, tell it with a comment in your `.tex` file (invisible in the PDF):
  ```latex
  % leanify: here \prec is the order defined in Section 2, not the usual one
  \begin{lemma} ...
  ```
  A note just above (or inside) a result applies to that result. A note in the preamble, or written
  `% leanify(all): ...`, applies to the whole paper. Adding or changing a note marks the affected
  results out of date. The **This is wrong…** button in the result panel (or the **Wrong?** link)
  writes such a note for you and checks again.
  If you are sure Leanify is wrong and don't want to re-check, **Dispute…** adds
  `% leanify-disputed: <reason>`. The result is then shown as *disputed*: never as certified, and
  nothing that relies on it counts as fully certified. Delete the line to withdraw the dispute.
- **Blueprint** (the graph button in the editor title, or *Leanify: Show blueprint*): the dependency
  graph of the paper's results, coloured by status. Solid green arrows are dependencies the Lean proof
  actually used; dashed ones are only cited in the text. Click a result to jump to it. Buttons check a
  single result, everything unchecked (in dependency order, after a confirmation), or just what a result
  still assumes. *Export HTML* writes a standalone page you can share.
- **Sharing with coauthors** (`leanify share`, command line): writes a folder, and optionally a zip, for
  people who do not use Leanify. It holds the blueprint (HTML, Graphviz `.dot`, and a one-page graph PDF
  if Graphviz is installed), one Lean file per checked result and a README explaining the statuses.
  Each Lean file starts with a header in plain mathematics: the status, the results it assumes, the Lean
  statement read back into mathematics, the formalisation notes and where each hypothesis comes from.
  `--rename-import Dev.Lib=Pub.Lib` rewrites imports (e.g. from your library's development name to its
  published one), and `--check-project DIR` compiles every file with `lake env lean` in that Lake project,
  so you know the files work for others before sending them. That project also fixes the versions the
  shared `lean/` folder is pinned to: it gets a `lakefile.toml` and `lean-toolchain`, so it opens in VS
  Code and builds with `lake exe cache get`. With `--library-url URL`, the library is required from that
  URL at the commit checked out in `--check-project` (Leanify warns if that commit is not pushed or the
  project has uncommitted changes); without it, Mathlib is pinned to the project's version.
  `--no-lake-project` leaves these files out. No Lean file is written for results that could not be
  formalised.
- **Cache.** Results are kept in `.leanify/cache/` next to the `.tex` file and reappear when you reopen
  it. A result is reused as long as its own statement and proof, the macros and the definitions are
  unchanged: editing elsewhere, or adding lines, does not invalidate it. If the statement of a result its
  Lean proof used changes, it is marked **out of date**. Certificates and counterexamples are reused
  whichever model found them; an inconclusive verdict is redone with a different model, or when the
  results available to the proof change.
- **Head start.** When a result that was certified before has to be checked again (you edited it, its
  surroundings, or a result it cites), the model is given the last Lean proof certified for it as a
  starting point. It still has to match the current text, and the new submission is verified from
  scratch; the head start only saves work, and keeps a working route (e.g. one that avoids a step the
  paper justifies only by a citation) from being lost. `--no-head-start` turns it off.
- **Best partial attempt.** A check that ends with `sorry` left is kept in `.leanify/cache/partials/` if it
  is the best so far for that result (a proof carried out step by step beats a bare statement, then fewer
  `sorry`s; ties go to the newer). When there is no certificate to offer, the next check of the result
  starts from it, told where it stopped, so progress made by one run is not lost to a less lucky one.
- **Frozen statements.** Each check formalises the statement afresh, so two runs can encode it
  differently and are then not comparable. When you accept a formalisation (its `leanify_main` header,
  the definitions it uses, and its back-translation), freeze it:
  ```
  node dist/cli.js freeze paper.tex lem:form            # from the last check of lem:form
  node dist/cli.js freeze paper.tex lem:form --from-job .leanify/jobs/J...   # from a given check
  node dist/cli.js unfreeze paper.tex lem:form
  ```
  Later checks are given the frozen statement and must use it verbatim (comments and layout may differ):
  a submission that changes it is refused at `submit`, before Lean runs. A frozen statement lapses when
  you edit the LaTeX statement; freeze again after checking the new formalisation. Frozen statements are
  kept in `.leanify/frozen/`.
- `.leanify/jobs/<id>/` keeps the prompt, every Lean attempt and the final result (a `.gitignore` is
  created for you).
- Cost: for API providers, token counts (and a cost estimate for Claude models) are shown in the result
  panel. `leanify.agent.maxTurns` and `leanify.agent.timeoutMinutes` limit each check.

## Command line

The same pipeline runs without VS Code. The configuration goes in `leanify.config.json`, with the same
shape as the settings: `{"runner": {...}, "library": {...}, "agent": {...}, "anthropic": {...}, "openai": {...}, "codex": {...},
"antigravity": {...}}`. API keys come from the environment.

```
node dist/cli.js test-connection
node dist/cli.js check paper.tex:120 [--provider claude-code|codex|antigravity|anthropic|openai] [--preset gemini] [--model M] [--no-cache] [--json]
node dist/cli.js blueprint paper.tex [--html out.html] [--dot out.dot] [--json]   # status of every result; runs nothing
node dist/cli.js share paper.tex --out DIR [--zip out.zip] [--rename-import FROM=TO] [--library-url URL] [--check-project LAKEDIR [--jobs N]]
node dist/cli.js verify Foo.lean [--claimed certified]     # run the trust-boundary checks on a file
node dist/cli.js probe Foo.lean h1 h2                      # which hypotheses are redundant
node dist/cli.js library-summary DIR [--out lib.md] [--roots A,B] [--brief | --no-theorems] [--no-docs]
```

## Development

```
npm install
npm run build      # esbuild -> dist/extension.js, dist/mcpServer.js, dist/cli.js
npm test           # unit tests, including the agent loops against mock API servers
npm run package    # minified build -> leanify-<version>.vsix
```

The prompts are in `prompts/system.md` (the main check) and `prompts/explore.md` (strengthenings).
They are provider-neutral.
