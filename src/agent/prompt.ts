import { TexDocument, TexEnv, envDisplayName, leanNameFromLabel, numbered } from "../tex/parse";
import { availableContext } from "../tex/deps";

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
  const cited = new Set([...target.refs, ...(target.proof?.refs ?? [])]);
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

export function buildTask(opts: {
  texText: string; texFile: string; doc: TexDocument; target: TexEnv; axioms: ContextAxiom[]; leanVersion: string;
}): string {
  const { texText, texFile, doc, target, axioms, leanVersion } = opts;
  const parts: string[] = [];
  const p = target.proof;
  parts.push(`# Task\n\nCheck ${envDisplayName(target)} from \`${texFile}\`` +
    (!p ? `. (No proof of it was found in the file: formalise the statement and try to prove it yourself; report verdict statement_only if you cannot.)`
      : p.deferred ? `, together with its proof. The paper states this result early and proves it later (lines ${p.beginLine}-${p.endLine}), after preliminary results that the proof may use.`
      : `, together with its proof.`));
  parts.push(`Lean environment:\n${leanVersion || "(unknown version)"}`);

  if (doc.macros.length) parts.push(`## Macros from the preamble\n\n\`\`\`latex\n${clip(doc.macros.join("\n"))}\n\`\`\``);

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

  parts.push(`## The result to check (source lines numbered as in the file)\n\n\`\`\`latex\n${numbered(texText, target.beginLine, target.endLine)}\n\`\`\``);
  if (p) parts.push(`## Its proof${p.deferred ? " (given later in the paper)" : ""}\n\n\`\`\`latex\n${numbered(texText, p.beginLine, p.endLine)}\n\`\`\``);
  parts.push(`Use the line numbers above (L<n>) in \`-- tex:L<n>\` comments and in first_problem.tex_line. ` +
    `When finished, call \`submit\`.`);
  return parts.join("\n\n");
}

export function buildExploreTask(opts: { texText: string; target: TexEnv; leanCode: string; backTranslation: string; leanVersion: string }): string {
  const { texText, target, leanCode, backTranslation, leanVersion } = opts;
  const p = target.proof;
  const src = numbered(texText, target.beginLine, target.endLine) + (p ? `\n...\n${numbered(texText, p.beginLine, p.endLine)}` : "");
  return [
    `# Task\n\nFind and prove stronger versions of ${envDisplayName(target)}.`,
    `Lean environment:\n${leanVersion}`,
    `## The LaTeX\n\n\`\`\`latex\n${src}\n\`\`\``,
    `## Certified Lean formalisation (statement reads: ${backTranslation})\n\n\`\`\`lean\n${leanCode}\n\`\`\``,
    `When finished, call \`submit\`.`,
  ].join("\n\n");
}
