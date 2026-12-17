// Declared dependencies between the results of a paper (from \ref/\cref/\uses in statements and
// proofs), and the context a proof may use without circular reasoning.

import { TexDocument, TexEnv, extractRefs } from "./parse";

export interface DepEdge { from: string; to: string; via: "statement" | "proof" }

/** Direct declared dependencies of `e` (ids), split by where they are cited. */
export function directDeps(doc: TexDocument, e: TexEnv): { statement: TexEnv[]; proof: TexEnv[] } {
  const look = (labels: string[]) => labels.map((l) => doc.byLabel.get(l)).filter((x): x is TexEnv => !!x && x !== e);
  return { statement: look(e.refs), proof: look(e.proof?.refs ?? []) };
}

export function edges(doc: TexDocument): DepEdge[] {
  const out: DepEdge[] = [];
  for (const e of doc.envs) {
    const d = directDeps(doc, e);
    for (const s of d.statement) out.push({ from: s.id, to: e.id, via: "statement" });
    for (const p of d.proof) if (!d.statement.includes(p)) out.push({ from: p.id, to: e.id, via: "proof" });
  }
  return out;
}

/** Every result/definition that (transitively, by its declared citations) depends on `target`. */
export function dependents(doc: TexDocument, target: TexEnv): Set<TexEnv> {
  const rev = new Map<string, TexEnv[]>();
  for (const e of doc.envs) {
    const d = directDeps(doc, e);
    for (const x of [...d.statement, ...d.proof]) {
      if (!rev.has(x.id)) rev.set(x.id, []);
      rev.get(x.id)!.push(e);
    }
  }
  const seen = new Set<TexEnv>();
  const stack = [target];
  while (stack.length) {
    for (const e of rev.get(stack.pop()!.id) ?? []) if (!seen.has(e) && e !== target) { seen.add(e); stack.push(e); }
  }
  return seen;
}

/**
 * For a result stated without a proof environment, the labels cited in the paragraph directly before
 * it (only blank lines in between). Papers often justify such a result there ("Theorem~\ref{x} allows
 * ... the results are as follows."), so those results may be cited by the check.
 */
export function leadInRefs(doc: TexDocument, target: TexEnv): string[] {
  if (target.proof) return [];
  const prev = [...doc.prose].reverse().find((b) => b.endLine < target.beginLine);
  if (!prev) return [];
  const between = doc.envs.some((e) => e !== target && e.beginLine > prev.endLine && e.beginLine < target.beginLine);
  if (between) return [];
  return extractRefs(prev.lines.join("\n")).filter((r) => r !== target.label);
}

/**
 * What the proof of `target` may rely on:
 *  - (a result with no proof environment also "cites" what the paragraph just before it cites);
 *  - results/definitions appearing before the proof (for a proof given later in the paper, this
 *    includes the preliminary results stated in between), plus anything the proof cites explicitly,
 *    wherever it is;
 *  - minus `target` itself and anything that (by its citations) depends on `target`, which would
 *    make the argument circular;
 *  - minus results whose proof is deferred past `target` (Theorem 1 stated early, proved after
 *    `target`), unless `target` cites them explicitly: their proof may well use `target`.
 */
export function availableContext(doc: TexDocument, target: TexEnv): { results: TexEnv[]; definitions: TexEnv[]; excluded: TexEnv[] } {
  const anchor = target.proof?.deferred ? target.proof.beginLine : target.beginLine;
  const cited = new Set([...target.refs, ...(target.proof?.refs ?? []), ...leadInRefs(doc, target)]);
  const isCited = (e: TexEnv) => e.label !== undefined && cited.has(e.label);
  const circular = dependents(doc, target);
  // Results proved after this point, and everything that relies on them (e.g. a corollary stated
  // right after Theorem 1 in the introduction), could rest on `target`: not offered unless cited.
  const provedLater = new Set<TexEnv>();
  for (const e of doc.envs) if (e.proof?.deferred && e.proof.beginLine > anchor) {
    provedLater.add(e);
    dependents(doc, e).forEach((x) => provedLater.add(x));
  }
  const ok = (e: TexEnv) => e !== target && ((e.endLine < anchor && !provedLater.has(e)) || isCited(e));
  const candidates = doc.envs.filter(ok);
  return {
    results: candidates.filter((e) => e.role === "result" && !circular.has(e)),
    definitions: candidates.filter((e) => e.role === "definition" && !circular.has(e)),
    excluded: candidates.filter((e) => circular.has(e)),
  };
}

/** Results in an order where everything a result cites comes before it (cycles broken by position). */
export function dependencyOrder(doc: TexDocument): TexEnv[] {
  const results = doc.envs.filter((e) => e.role === "result");
  const out: TexEnv[] = [];
  const state = new Map<TexEnv, 1 | 2>();
  const visit = (e: TexEnv) => {
    if (state.get(e)) return; // 1 = in progress (cycle: ignore the back edge), 2 = done
    state.set(e, 1);
    const d = directDeps(doc, e);
    for (const x of [...d.statement, ...d.proof]) if (x.role === "result") visit(x);
    state.set(e, 2);
    out.push(e);
  };
  for (const e of results) visit(e);
  return out;
}
