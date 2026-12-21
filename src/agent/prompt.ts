import { LabelledBlock, Note, ProseBlock, TexDocument, TexEnv, envDisplayName, leanNameFromLabel, numbered } from "../tex/parse";
import { availableContext, leadInRefs } from "../tex/deps";

export interface ContextAxiom { name: string; texRef: string; env: TexEnv }

const MAX_RESULTS = 40;
const MAX_DEFS = 40;
const MAX_BODY = 2500;

const clip = (s: string) => (s.length > MAX_BODY ? s.slice(0, MAX_BODY) + " [...truncated]" : s);

/** The Lean axiom name under which a result may be cited (stable: derived from its id). */
export function axiomName(e: TexEnv): string {
  return leanNameFromLabel(e.id, e.id);
}

/**
 * Results the proof of `target` may cite, each with a Lean axiom name: everything stated before the
 * proof (or before the statement, if the proof follows it directly), plus anything the proof cites,
 * minus results that depend on `target` (circular). Cited ones are always kept; otherwise the most
 * recent MAX_RESULTS.
 */
export function contextAxioms(doc: TexDocument, target: TexEnv): ContextAxiom[] {
  const { results } = availableContext(doc, target);
  const cited = new Set([...target.refs, ...(target.proof?.refs ?? []), ...leadInRefs(doc, target)]);
  const keep = results.filter((e, i) => (e.label && cited.has(e.label)) || i >= results.length - MAX_RESULTS);
  const used = new Set<string>();
  return keep.map((e) => {
    let name = axiomName(e);
    for (let n = 2; used.has(name); n++) name = `${axiomName(e)}_${n}`;
    used.add(name);
    return { name, texRef: envDisplayName(e), env: e };
  });
}

export function contextDefinitions(doc: TexDocument, target: TexEnv): TexEnv[] {
  return availableContext(doc, target).definitions.slice(-MAX_DEFS);
}

const MAX_PROSE = 8000;      // characters of running text sent with a check
const MAX_PARAGRAPH = 1500;

/** The line from which the proof is read: the proof itself if it comes later, else the statement. */
const anchorOf = (t: TexEnv) => (t.proof?.deferred ? t.proof.beginLine : t.beginLine);

/** Every paragraph before the result that looks like it defines notation (whatever the budget). */
export function definitionalProse(doc: TexDocument, target: TexEnv): ProseBlock[] {
  return doc.prose.filter((b) => b.endLine < anchorOf(target) && b.definitional);
}

/**
 * Running text sent with a check, so that notation defined in passing ("we write a ≺ b if ...") is
 * seen: the paragraphs just before the statement (and before a proof given later), and every earlier
 * paragraph that looks definitional, nearest first, within a budget. Returned in document order.
 */
export function contextProse(doc: TexDocument, target: TexEnv): ProseBlock[] {
  const anchor = anchorOf(target);
  const before = (line: number) => doc.prose.filter((b) => b.endLine < line);
  const near = new Set([...before(target.beginLine).slice(-3), ...(target.proof?.deferred ? before(target.proof.beginLine).slice(-2) : [])]);
  const cands = doc.prose.filter((b) => b.endLine < anchor && (b.definitional || near.has(b)))
    .sort((a, b) => Number(near.has(b)) - Number(near.has(a)) || b.endLine - a.endLine);
  const out: ProseBlock[] = [];
  let used = 0;
  for (const b of cands) {
    const len = Math.min(b.lines.join("\n").length, MAX_PARAGRAPH);
    if (used + len > MAX_PROSE) continue;
    used += len;
    out.push(b);
  }
  return out.sort((a, b) => a.beginLine - b.beginLine);
}

function renderProse(b: ProseBlock): string {
  let left = MAX_PARAGRAPH;
  const out: string[] = [];
  for (let i = 0; i < b.lines.length && left > 0; i++) {
    const t = b.lines[i].length > left ? b.lines[i].slice(0, left) + " [...]" : b.lines[i];
    left -= b.lines[i].length;
    out.push(`L${b.beginLine + i}: ${t}`);
  }
  return out.join("\n");
}

const MAX_CITED = 20000;     // characters of cited tables, figures and equations sent with a check
const MAX_CITED_BLOCK = 12000;

/**
 * Tables, figures, displayed equations etc. (labelled environments outside theorem-like ones and
 * proofs) that the statement or its proof cites, in order of first citation, within a budget.
 */
export function citedMaterial(doc: TexDocument, target: TexEnv): LabelledBlock[] {
  const out: LabelledBlock[] = [];
  let used = 0;
  for (const r of [...target.refs, ...(target.proof?.refs ?? [])]) {
    const b = doc.labelled.get(r);
    if (!b || out.some((o) => o.beginLine === b.beginLine)) continue;
    const len = Math.min(b.body.length, MAX_CITED_BLOCK);
    if (used + len > MAX_CITED) continue;
    used += len;
    out.push(b);
  }
  return out;
}

function renderCited(texText: string, b: LabelledBlock): string {
  const all = numbered(texText, b.beginLine, b.endLine);
  return all.length > MAX_CITED_BLOCK ? all.slice(0, MAX_CITED_BLOCK) + "\n[...truncated]" : all;
}

/** Notes from the author that apply to `target`: paper-wide ones first. */
export function notesFor(doc: TexDocument, target: TexEnv): Note[] {
  return [...doc.globalNotes, ...target.notes];
}

/** The author's own Lean library, as offered to the model. */
export interface LibraryContext {
  imports: string[];
  summary?: string;           // contents of `leanify.library.summaryFile`, already clipped
  index?: import("../lean/librarySearch").LibraryIndex;  // from `leanify.library.sourceDirs`: the library_search tool is offered
}

/** Prompt section describing the author's library ("" when none is configured). */
export function librarySection(lib?: LibraryContext): string {
  if (!lib?.imports.length) return "";
  const imports = lib.imports.map((m) => `import ${m}`).join("\n");
  return `## The author's Lean library\n\n` +
    `Besides Mathlib, the author has a Lean library of their own, built in the same Lean project. Your file may import ` +
    `these modules and their submodules (put the lines right after \`import Mathlib\`):\n\n\`\`\`lean\nimport Mathlib\n${imports}\n\`\`\`\n\n` +
    `The paper builds on this library. When the paper uses a notion that the library defines, use the library's ` +
    `definition rather than writing your own, provided it agrees with the paper (if it does not, follow the paper and say ` +
    `so in \`formalisation_notes\`). Use the library's theorems like Mathlib's: they are ordinary proved results, not ` +
    `axioms. Some may still depend on \`sorry\`; \`#print axioms <name>\` shows this, and a proof using one cannot be certified. ` +
    `Read exact signatures with \`#check @Name\` and \`#print Name\` in a \`lean_check\`.` +
    (lib.index ? `\n\nYou also have the \`library_search\` tool, which searches every declaration of these modules by name, signature and ` +
      `docstring. ${lib.summary ? "The summary below is only a selection: " : ""}before deciding that the library lacks a notion or a ` +
      `standard fact (a definition, conjugacy of something, a decomposition), search for it with a few words, and try a synonym or ` +
      `a part of a name if the first search finds nothing. Say in \`first_problem\` which searches you made if you conclude it is missing.` : "") +
    (lib.summary ? `\n\nSummary of the library (written by the author or generated from its source; names are fully qualified):\n\n${lib.summary}` :
      lib.index ? `\n\nNo summary of the library is given: find what you need with \`library_search\`, then \`#check\`.` :
      `\n\nNo summary of the library is available: explore it with \`#check\`, \`#print\` and \`open ... in #check\`.`);
}

/** A Lean proof certified for an earlier version of the result, offered as a starting point. */
export interface HeadStart {
  leanCode: string; timestamp: string; contextUsed: string[];
  /** "certificate" (default): Lean accepted it with no `sorry`. "partial": an earlier attempt that compiled with `sorry` left. */
  kind?: "certificate" | "partial";
  sorries?: number;
  /** For a partial attempt: where it stopped, in its own words. */
  stoppedAt?: string;
}

/** A statement frozen by the author (`leanify freeze`), to be used verbatim. */
export interface FrozenForTask { leanStatement: string; leanDefinitions: string[]; backTranslation: string; frozenAt: string }

export const MAX_HEAD_START = 60000;   // characters; a longer proof is not sent (truncated Lean is useless)

export function buildTask(opts: {
  texText: string; texFile: string; doc: TexDocument; target: TexEnv; axioms: ContextAxiom[]; leanVersion: string; library?: LibraryContext;
  headStart?: HeadStart; frozen?: FrozenForTask;
  /** Wall-clock limit of this run in minutes (`leanify.agent.timeoutMinutes`); the run is killed at the limit, with nothing submitted. */
  timeLimitMinutes?: number;
}): string {
  const { texText, texFile, doc, target, axioms, leanVersion, library, headStart, frozen, timeLimitMinutes } = opts;
  const parts: string[] = [];
  const p = target.proof;
  parts.push(`# Task\n\nCheck ${envDisplayName(target)} from \`${texFile}\`` +
    (!p ? `. (No proof of it was found in the file: formalise the statement and try to prove it yourself; report verdict statement_only if you cannot.)`
      : p.deferred ? `, together with its proof. The paper states this result early and proves it later (lines ${p.beginLine}-${p.endLine}), after preliminary results that the proof may use.`
      : `, together with its proof.`));
  parts.push(`Lean environment:\n${leanVersion || "(unknown version)"}`);
  if (timeLimitMinutes && timeLimitMinutes > 0) {
    const t = Math.round(timeLimitMinutes);
    const by = Math.max(1, Math.round(timeLimitMinutes * 2 / 3));
    parts.push(`Time limit: ${t} minute${t === 1 ? "" : "s"} for this whole run, counting your own thinking and writing as well as Lean. ` +
      `At the limit the run is stopped and anything not yet submitted is lost. Plan to submit by about minute ${by}.`);
  }
  const lib = librarySection(library);
  if (lib) parts.push(lib);

  const notes = notesFor(doc, target);
  if (notes.length) {
    parts.push(`## Notes from the author\n\nThe author wrote these for you (as \`% leanify:\` comments in the source) to explain notation or intent. ` +
      `They are authoritative about what the paper *means*; they are not evidence that anything is true.\n\n` +
      notes.map((n) => `- (line ${n.line}) ${clip(n.text)}`).join("\n"));
  }

  if (doc.macros.length) parts.push(`## Macros from the preamble\n\n\`\`\`latex\n${clip(doc.macros.join("\n"))}\n\`\`\``);

  const prose = contextProse(doc, target);
  if (prose.length) {
    parts.push(`## Text of the paper before this result\n\nThe paragraphs just before the result, and earlier ones that seem to introduce notation. ` +
      `Notation defined here (even in passing) means what the paper says, not its usual meaning.\n\n` +
      prose.map((b) => `\`\`\`latex\n${renderProse(b)}\n\`\`\``).join("\n\n"));
  }

  const defs = contextDefinitions(doc, target);
  if (defs.length) {
    parts.push(`## Definitions in the paper\n\n` + defs.map((d) =>
      `${envDisplayName(d)} (lines ${d.beginLine}-${d.endLine}):\n\`\`\`latex\n${clip(d.body)}\n\`\`\``).join("\n\n"));
  }

  if (axioms.length) {
    parts.push(`## Other results of the paper that the proof may cite\n\nIf (and only if) the proof uses one of these, state it as an axiom with the given name ` +
      `inside \`namespace Leanify.Context\`, faithfully. (Results that themselves depend on the result being checked are not listed: using them would be circular.)\n\n` +
      axioms.map((a) => `- \`Leanify.Context.${a.name}\`: ${a.texRef} (line ${a.env.beginLine})\n\`\`\`latex\n${clip(a.env.body)}\n\`\`\``).join("\n"));
  }

  const cited = citedMaterial(doc, target);
  if (cited.length) {
    parts.push(`## Tables, equations and figures that the result or its proof cites\n\nThese are part of what the result says ` +
      `(for example, "as in Table~\\ref{...}" makes the table's rows part of the statement): formalise them as such.\n\n` +
      cited.map((b) => `\\label{${b.label}} (${b.kind}, lines ${b.beginLine}-${b.endLine}):\n\`\`\`latex\n${renderCited(texText, b)}\n\`\`\``).join("\n\n"));
  }

  parts.push(`## The result to check (source lines numbered as in the file)\n\n\`\`\`latex\n${numbered(texText, target.beginLine, target.endLine)}\n\`\`\``);
  if (p) parts.push(`## Its proof${p.deferred ? " (given later in the paper)" : ""}\n\n\`\`\`latex\n${numbered(texText, p.beginLine, p.endLine)}\n\`\`\``);
  if (frozen) {
    parts.push(`## Frozen statement: use it verbatim\n\n` +
      `On ${frozen.frozenAt.slice(0, 10)} the author accepted the formalisation below of this result (read back as: ${clip(frozen.backTranslation)}). ` +
      `Use exactly this \`leanify_main\` header${frozen.leanDefinitions.length ? " and these definitions" : ""}; only comments and layout may differ. ` +
      `A submission that changes them is refused. Do not reformalise the statement: your job is the proof. ` +
      `If you believe the frozen statement is wrong, still use it, and say why in formalisation_notes.\n\n` +
      "```lean\n" + (frozen.leanDefinitions.length ? frozen.leanDefinitions.join("\n\n") + "\n\n" : "") + frozen.leanStatement + " := by\n  sorry\n```");
  }
  if (headStart && headStart.kind === "partial" && headStart.leanCode.length <= MAX_HEAD_START) {
    const used = headStart.contextUsed.length ? ` It assumed ${headStart.contextUsed.map((a) => `\`${a}\``).join(", ")}; ` +
      `use a context axiom only if it is still offered above, under the name given there.` : "";
    parts.push(`## Head start: the best earlier attempt (incomplete)\n\n` +
      `On ${headStart.timestamp.slice(0, 10)} an earlier check of this result produced the Lean file below. It compiled, ` +
      `with ${headStart.sorries ?? "some"} \`sorry\` left.${used} The library and the paper may have changed since.` +
      (headStart.stoppedAt ? ` That attempt reported where it stopped: ${clip(headStart.stoppedAt)}` : "") +
      `\n\nStart from it rather than from scratch: keep the steps it proved (re-check them: names may have changed), and ` +
      `spend your effort on its \`sorry\`s. For each one, search the library again (\`library_search\`, with short queries ` +
      `and synonyms) before concluding something is missing. ` +
      `Check that its statement says exactly what the result says now; if not, fix the statement first. ` +
      `It is not evidence that anything is true, and your submission is verified from scratch as usual.\n\n\`\`\`lean\n${headStart.leanCode}\n\`\`\``);
  } else if (headStart && headStart.leanCode.length <= MAX_HEAD_START) {
    const used = headStart.contextUsed.length ? ` It assumed ${headStart.contextUsed.map((a) => `\`${a}\``).join(", ")}; ` +
      `use a context axiom only if it is still offered above, under the name given there.` : ` It assumed no other result of the paper.`;
    parts.push(`## Head start: a Lean proof certified for an earlier version of this result\n\n` +
      `On ${headStart.timestamp.slice(0, 10)} Lean accepted the proof below, with no \`sorry\`, for an earlier version of the paper. ` +
      `Since then the result's wording, its proof, the surrounding text or the results it may cite have changed.${used} ` +
      `Start from it: check that its statement still says exactly what the result says now, adapt it to the current text, ` +
      `and reuse what still applies. Where it justified a step differently from the paper, you may keep that justification if the rules allow it (the author's argument is fine but the step needs another reason), and say so in the summary. ` +
      `It is not evidence that the current text is right, and your submission is verified from scratch as usual. ` +
      `If the current text no longer fits this proof, ignore it.\n\n\`\`\`lean\n${headStart.leanCode}\n\`\`\``);
  }
  parts.push(`Use the line numbers above (L<n>) in \`-- tex:L<n>\` comments and in first_problem.tex_line. ` +
    `When finished, call \`submit\`.`);
  return parts.join("\n\n");
}

export function buildExploreTask(opts: { texText: string; target: TexEnv; leanCode: string; backTranslation: string; leanVersion: string; library?: LibraryContext }): string {
  const { texText, target, leanCode, backTranslation, leanVersion, library } = opts;
  const p = target.proof;
  const src = numbered(texText, target.beginLine, target.endLine) + (p ? `\n...\n${numbered(texText, p.beginLine, p.endLine)}` : "");
  return [
    `# Task\n\nFind and prove stronger versions of ${envDisplayName(target)}.`,
    `Lean environment:\n${leanVersion}`,
    ...(library?.imports.length ? [librarySection(library)] : []),
    `## The LaTeX\n\n\`\`\`latex\n${src}\n\`\`\``,
    `## Certified Lean formalisation (statement reads: ${backTranslation})\n\n\`\`\`lean\n${leanCode}\n\`\`\``,
    `When finished, call \`submit\`.`,
  ].join("\n\n");
}
