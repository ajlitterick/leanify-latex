// Command-line front end, for development and scripting (usage text below).

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { mergeConfig, LeanifyConfig, secretsFromEnv, configProblem, describeAgent, isProviderId, PROVIDER_IDS, OPENAI_PRESETS, OpenAIPresetId } from "./config";
import { makeRunner, smokeTest, libraryTest, libraryTestAdvice } from "./lean/runner";
import { verifyCode, probeUnused, Verdict } from "./lean/verify";
import { formatDiagnostics } from "./lean/diagnostics";
import { runCheck, verdictLabel } from "./pipeline";
import { parseTex, envAtLine, TexDocument, TexEnv } from "./tex/parse";
import { cacheDirFor, lookup } from "./cache";
import { makeFrozen, removeFrozen, writeFrozen } from "./frozen";
import { validateCachedResult } from "./util/validate";
import { buildBlueprint, renderBlueprintHtml, renderDot, renderText } from "./blueprint";
import { summariseLibrary } from "./lean/librarySummary";
import { buildLibraryIndex, formatHits, searchIndex } from "./lean/librarySearch";
import { writeShare, compileShared, zipFolder, shareProjectFrom } from "./share";

const USAGE = `usage:
  leanify check FILE.tex:LINE [--no-cache] [--no-head-start] [--json]
  leanify blueprint FILE.tex [--html OUT.html] [--dot OUT.dot] [--json]
                                             status of every result from the cache (runs nothing)
  leanify share FILE.tex --out DIR [--zip OUT.zip] [--rename-import FROM=TO ...] [--library-url URL]
                [--check-project LAKEDIR [--jobs N] [--no-lake-project]]
                                             a folder for coauthors: blueprint, one Lean file per result
                                             with a plain-mathematics header, index and README (runs
                                             nothing, unless --check-project compiles the files there)
  leanify test-connection                    also checks that library.imports can be imported
  leanify library-summary DIR [--out FILE] [--roots A,B] [--brief | --no-theorems] [--no-docs]
                                             Markdown summary of a Lean library's definitions and
                                             theorems, for library.summaryFile (runs nothing)
  leanify library-search DIR QUERY [--roots A,B] [--module M] [--limit N]
                                             what the model's library_search tool returns for QUERY
                                             (runs nothing)
  leanify freeze FILE.tex LABEL|LINE [--from-job JOBDIR]
                                             accept the Lean statement of the last check of a result (or
                                             of JOBDIR/result.json): later checks must use it verbatim,
                                             until the LaTeX statement changes (runs nothing)
  leanify unfreeze FILE.tex LABEL|LINE       drop a frozen statement
  leanify verify FILE.lean [--claimed certified]
  leanify probe FILE.lean h1 h2 ...          recompile without each hypothesis
common options:
  --config cfg.json        default: ./leanify.config.json if present (same shape as the settings:
                           {"runner": {...}, "agent": {...}, "anthropic": {...}, "openai": {...}})
  --provider P             claude-code | codex | antigravity | anthropic | openai
  --preset NAME            OpenAI-compatible preset: openai, openrouter, gemini, deepseek, mistral,
                           ollama, lmstudio, llamacpp, vllm, custom
  --model M                model for the chosen provider
API keys come from the environment: ANTHROPIC_API_KEY (or an \`ant auth login\` profile),
OPENAI_API_KEY, OPENROUTER_API_KEY, GEMINI_API_KEY, DEEPSEEK_API_KEY, MISTRAL_API_KEY.
The claude-code, codex and antigravity providers use the login of the \`claude\`, \`codex\` and \`agy\` CLIs.`;

/** A result given by its label (or id) or by a line inside it. */
function findEnv(doc: TexDocument, which: string): TexEnv | undefined {
  if (/^\d+$/.test(which)) return envAtLine(doc, +which);
  return doc.byLabel.get(which) ?? doc.envs.find((e) => e.id === which);
}

function usage(): never {
  console.error(USAGE);
  process.exit(2);
}

const VALUE_FLAGS = new Set(["--config", "--provider", "--preset", "--model", "--claimed", "--context", "--html", "--dot", "--out", "--roots", "--zip", "--rename-import", "--library-url", "--check-project", "--jobs", "--module", "--limit", "--from-job"]);

function positionalArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (VALUE_FLAGS.has(args[i])) { i++; continue; }
    if (args[i].startsWith("--")) continue;
    out.push(args[i]);
  }
  return out;
}

const uniqueSuffix = () => crypto.randomBytes(3).toString("hex");

function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function optAll(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length - 1; i++) if (args[i] === name) out.push(args[i + 1]);
  return out;
}

function loadConfig(args: string[]): LeanifyConfig {
  const p = opt(args, "--config") ?? (fs.existsSync("leanify.config.json") ? "leanify.config.json" : undefined);
  const cfg = mergeConfig(p ? JSON.parse(fs.readFileSync(p, "utf8")) : {});
  const provider = opt(args, "--provider");
  if (provider) {
    if (!isProviderId(provider)) { console.error(`unknown --provider "${provider}" (expected one of: ${PROVIDER_IDS.join(", ")})`); process.exit(2); }
    cfg.agent.provider = provider;
  }
  const preset = opt(args, "--preset");
  if (preset) {
    if (!(preset in OPENAI_PRESETS)) { console.error(`unknown --preset "${preset}" (expected one of: ${Object.keys(OPENAI_PRESETS).join(", ")})`); process.exit(2); }
    cfg.openai.preset = preset as OpenAIPresetId;
  }
  const model = opt(args, "--model");
  if (model) {
    if (cfg.agent.provider === "anthropic") cfg.anthropic.model = model;
    else if (cfg.agent.provider === "openai") cfg.openai.model = model;
    else if (cfg.agent.provider === "codex") cfg.codex.model = model;
    else if (cfg.agent.provider === "antigravity") cfg.antigravity.model = model;
    else cfg.claudeCode.model = model;
  }
  return cfg;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "blueprint") {
    const texFile = path.resolve(args[0] ?? usage());
    const doc = parseTex(fs.readFileSync(texFile, "utf8"));
    const bp = buildBlueprint(doc, path.basename(texFile), cacheDirFor(path.dirname(texFile)));
    for (const p of doc.orphanProofs) console.error(`warning: proof at lines ${p.beginLine}-${p.endLine} not attributed: ${p.reason}`);
    const html = opt(args, "--html"), dot = opt(args, "--dot");
    if (html) { fs.writeFileSync(html, renderBlueprintHtml(bp, { interactive: false }), "utf8"); console.error(`wrote ${html}`); }
    if (dot) { fs.writeFileSync(dot, renderDot(bp), "utf8"); console.error(`wrote ${dot}`); }
    if (args.includes("--json")) console.log(JSON.stringify({ ...bp, nodes: bp.nodes.map(({ result, ...n }) => ({ ...n, verdict: result?.verdict })) }, null, 2));
    else console.log(renderText(bp));
    return;
  }
  if (cmd === "share") {
    const texFile = path.resolve(positionalArgs(args)[0] ?? usage());
    const out = opt(args, "--out") ?? usage();
    const renameImports = optAll(args, "--rename-import").map((r): [string, string] => {
      const m = /^([^=\s]+)=([^=\s]+)$/.exec(r);
      if (!m) { console.error(`--rename-import expects FROM=TO, got "${r}"`); process.exit(2); }
      return [m[1], m[2]];
    });
    const doc = parseTex(fs.readFileSync(texFile, "utf8"));
    const bp = buildBlueprint(doc, path.basename(texFile), cacheDirFor(path.dirname(texFile)));
    const libraryUrl = opt(args, "--library-url");
    const project = opt(args, "--check-project");
    let s;
    try {
      // The project the files are compiled in also fixes the versions the shared lean/ folder is pinned to.
      const pinned = project && !args.includes("--no-lake-project") ? shareProjectFrom(project, libraryUrl) : undefined;
      for (const w of pinned?.warnings ?? []) console.error(`warning: ${w}`);
      s = writeShare(bp, texFile, out, { renameImports, ...(libraryUrl ? { libraryUrl } : {}), ...(pinned ? { project: pinned } : {}) });
    }
    catch (e) { console.error(String(e instanceof Error ? e.message : e)); process.exit(1); }
    console.error(`wrote ${out}: blueprint, ${s.leanFiles.length} Lean files, README${s.graphPdf ? ", graph PDF" : " (install Graphviz for a one-page graph PDF)"}`);
    let failed = 0;
    if (project) {
      const jobs = Number(opt(args, "--jobs") ?? 4);
      console.error(`compiling ${s.leanFiles.length} files in ${project} (${jobs} at a time)...`);
      for (const c of await compileShared(s.leanFiles, project, jobs)) {
        const extra = (c.axioms ?? []).filter((a) => !["propext", "Classical.choice", "Quot.sound", "sorryAx"].includes(a));
        if (!c.ok) failed++;
        console.log(`${c.ok ? "OK  " : "FAIL"} ${path.basename(c.file)}${c.sorry ? "  (uses sorry)" : ""}${extra.length ? `  assumes: ${extra.join(", ")}` : ""}`);
        if (!c.ok) console.log(c.log.split("\n").filter((l) => /error/.test(l)).slice(0, 5).map((l) => "     " + l).join("\n"));
      }
    }
    const zip = opt(args, "--zip");
    if (zip) {
      try { zipFolder(out, zip); console.error(`wrote ${zip}`); }
      catch (e) { console.error(String(e instanceof Error ? e.message : e)); process.exit(1); }
    }
    process.exit(failed ? 1 : 0);
  }
  if (cmd === "library-search") {
    const [dir, ...words] = positionalArgs(args);
    if (!dir || !words.length) usage();
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) { console.error(`not a folder: ${dir}`); process.exit(2); }
    const roots = opt(args, "--roots")?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
    const query = words.join(" ");
    const limit = opt(args, "--limit");
    const index = buildLibraryIndex([dir], roots);
    process.stdout.write(formatHits(query, searchIndex(index, query, { module: opt(args, "--module"), limit: limit ? Number(limit) : undefined })) + "\n");
    return;
  }
  if (cmd === "freeze" || cmd === "unfreeze") {
    const [tex, which] = positionalArgs(args);
    if (!tex || !which) usage();
    const texFile = path.resolve(tex);
    const doc = parseTex(fs.readFileSync(texFile, "utf8"));
    const target = findEnv(doc, which);
    if (!target) { console.error(`no result ${/^\d+$/.test(which) ? "at line" : "with label or id"} ${which} in ${tex}`); process.exit(2); }
    const workDir = path.dirname(texFile);
    if (cmd === "unfreeze") {
      console.log(removeFrozen(workDir, target.id) ? `Unfroze the statement of ${target.id}.` : `No frozen statement for ${target.id}.`);
      return;
    }
    const jobDir = opt(args, "--from-job");
    let r;
    if (jobDir) {
      try { r = validateCachedResult(JSON.parse(fs.readFileSync(path.join(jobDir, "result.json"), "utf8"))); } catch { r = undefined; }
      if (!r) { console.error(`no readable result.json in ${jobDir}`); process.exit(2); }
      if (r.env.id !== target.id) { console.error(`${jobDir} checked ${r.env.id}, not ${target.id}`); process.exit(2); }
    } else {
      const c = lookup(cacheDirFor(workDir), doc, target);
      if (c.kind === "miss") { console.error(`${target.id} has no cached check for its current text: check it first, or pass --from-job`); process.exit(2); }
      r = c.result;
    }
    if (r.verdict === "rejected" || r.verdict === "unformalisable" || r.verdict === "refuted") {
      console.error(`the check of ${target.id} ended ${r.verdict}: there is no statement worth freezing`); process.exit(2);
    }
    const f = makeFrozen(target, r.leanCode, r.backTranslation, r.timestamp);
    if (!f) { console.error(`no \`theorem leanify_main\` in the Lean code of that check`); process.exit(2); }
    const out = writeFrozen(workDir, f);
    console.log(`Froze the statement of ${target.id} (from the check of ${r.timestamp.slice(0, 16)}), in ${out}:\n`);
    if (f.leanDefinitions.length) console.log(f.leanDefinitions.join("\n\n") + "\n");
    console.log(f.leanStatement + "\n\nRead back as: " + (f.backTranslation || "(none)"));
    return;
  }
  if (cmd === "library-summary") {
    const dir = positionalArgs(args)[0] ?? usage();
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) { console.error(`not a folder: ${dir}`); process.exit(2); }
    const roots = opt(args, "--roots")?.split(",").map((s) => s.trim()).filter(Boolean);
    const { markdown, modules, decls } = summariseLibrary(dir, { theorems: !args.includes("--no-theorems"), docs: !args.includes("--no-docs"), brief: args.includes("--brief"), roots });
    const out = opt(args, "--out");
    if (out) fs.writeFileSync(out, markdown, "utf8");
    else process.stdout.write(markdown);
    console.error(`${modules} modules, ${decls} declarations, ${markdown.length} characters${out ? `: wrote ${out}` : ""}`);
    return;
  }
  const cfg = loadConfig(args);
  const runner = makeRunner(cfg.runner);
  const ac = new AbortController();
  process.on("SIGINT", () => ac.abort());

  if (cmd === "test-connection") {
    console.log(`runner: ${runner.describe()}`);
    console.log(await runner.versionInfo());
    const r = await smokeTest(runner, ac.signal);
    console.log(`smoke test: exit ${r.exitCode} in ${r.seconds.toFixed(1)}s\n${formatDiagnostics(r.diagnostics)}`);
    let ok = r.exitCode === 0;
    if (ok && cfg.library.imports.length) {
      const l = await libraryTest(runner, cfg.library.imports, ac.signal);
      console.log(`${libraryTestAdvice(l, cfg.library.imports)} [${l.seconds.toFixed(1)}s]\n${formatDiagnostics(l.diagnostics)}`);
      ok = l.exitCode === 0;
    }
    process.exit(ok ? 0 : 1);
  }

  if (cmd === "verify") {
    const file = positionalArgs(args)[0] ?? usage();
    const claimed = (opt(args, "--claimed") ?? "certified") as Verdict;
    const ctxFlag = opt(args, "--context");
    const allowedContext = ctxFlag !== undefined ? ctxFlag.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    const out = await verifyCode(runner, fs.readFileSync(file, "utf8"), `LeanifyVerify_${uniqueSuffix()}`, claimed, ac.signal,
      { ...(allowedContext !== undefined ? { allowedContext } : {}), allowedImports: cfg.library.imports });
    console.log(JSON.stringify({ verdict: out.verdict, axioms: out.axioms, contextUsed: out.contextUsed, issues: out.issues }, null, 2));
    process.exit(out.verdict === claimed ? 0 : 1);
  }

  if (cmd === "probe") {
    const pos = positionalArgs(args);
    const file = pos[0] ?? usage();
    const hyps = pos.slice(1);
    const red = await probeUnused(runner, fs.readFileSync(file, "utf8"), `LeanifyProbe_${uniqueSuffix()}`, hyps, ac.signal, console.log,
      { allowedImports: cfg.library.imports });
    console.log(`redundant: ${red.join(", ") || "none"}`);
    return;
  }

  if (cmd === "check") {
    const spec = args[0] ?? usage();
    const m = /^(.*):(\d+)$/.exec(spec);
    if (!m) usage();
    const texFile = path.resolve(m[1]);
    const secrets = secretsFromEnv(cfg);
    const problem = configProblem(cfg, secrets);
    if (problem) { console.error(problem.message); process.exit(2); }
    const result = await runCheck({
      texText: fs.readFileSync(texFile, "utf8"), texFile, line: +m[2], config: cfg, secrets,
      workDir: path.dirname(texFile), extensionRoot: path.resolve(__dirname, ".."), nodeExecutable: process.execPath,
      log: (s) => console.error(`[leanify] ${s}`), signal: ac.signal, useCache: !args.includes("--no-cache"), headStart: !args.includes("--no-head-start"),
    });
    if (args.includes("--json")) { console.log(JSON.stringify(result, null, 2)); return; }
    console.log(`\n== ${result.env.displayName}: ${verdictLabel(result)}${result.fromCache ? " (cached)" : ""}`);
    console.log(result.summary);
    if (result.firstProblem) console.log(`First problem (line ${result.firstProblem.tex_line}, ${result.firstProblem.kind}): ${result.firstProblem.explanation}`);
    if (result.issues.length) console.log(`Verification notes:\n  ${result.issues.join("\n  ")}`);
    if (result.contextUsed.length) console.log(`Relies on: ${result.contextUsed.map((c) => c.texRef ?? c.axiom).join("; ")}`);
    if (result.unusedHypotheses.length) console.log(`Redundant hypotheses (verified): ${result.unusedHypotheses.join(", ")}`);
    for (const s of result.strengthenings) console.log(`Strengthening [${s.verified ? "verified" : "untested"}]: ${s.description}`);
    console.log(`\nLean statement:\n${result.leanStatement}\nReads: ${result.backTranslation}`);
    const cost = result.costUsd !== undefined ? `, ${result.costIsEstimate ? "~" : ""}$${result.costUsd.toFixed(2)}` : "";
    const toks = result.tokens ? `, ${result.tokens.input + (result.tokens.cacheRead ?? 0) + (result.tokens.cacheWrite ?? 0)} in / ${result.tokens.output} out tokens` : "";
    console.log(`\n[${result.agent ?? describeAgent(cfg)}; ${result.seconds}s${cost}${toks}; job ${result.jobDir}]`);
    process.exit(result.verdict === "certified" ? 0 : 1);
  }
  usage();
}

main().catch((e) => { console.error(e?.stack ?? e); process.exit(1); });
