// Frozen statements. Each check formalises the statement afresh, so two runs on the same result can
// state it differently (another encoding of a notion, a hypothesis split differently) and are then
// not comparable. Once the author has accepted a formalisation (its Lean statement and the
// definitions it uses, read back in `backTranslation`), `leanify freeze` stores it; later checks of
// the same result are told to use it verbatim, and a submission whose `leanify_main` header or
// definitions differ is refused. A frozen statement applies only while the LaTeX statement is
// unchanged: when the author edits the result, it is ignored (and reported) until frozen again.

import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { TexEnv, shortHash } from "./tex/parse";
import { MAIN } from "./lean/verify";
import { extractDecl, extractDefinitionChunks, normLean } from "./lean/decls";

export interface FrozenStatement {
  version: 1;
  id: string;                  // the result's id (its label when it has one)
  statementHash: string;       // of the LaTeX statement it formalises
  leanStatement: string;       // `theorem leanify_main ...` up to `:=`
  leanDefinitions: string[];   // top-level definitions the statement uses, one per declaration
  backTranslation: string;     // what the author accepted, in words
  frozenAt: string;
  fromResult: string;          // timestamp of the check it was taken from
}

export const frozenDir = (workDir: string) => path.join(workDir, ".leanify", "frozen");

/** File name for a result id: ids are labels such as `lem:form`, so keep them Windows-legal. */
export function frozenFile(workDir: string, id: string): string {
  const safe = id.replace(/[^A-Za-z0-9_.-]/g, "_");
  const tag = crypto.createHash("sha1").update(id).digest("hex").slice(0, 6);
  return path.join(frozenDir(workDir), `${safe}-${tag}.json`);
}

export function readFrozen(workDir: string, id: string): FrozenStatement | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(frozenFile(workDir, id), "utf8"));
    if (v && v.version === 1 && v.id === id && typeof v.leanStatement === "string" && Array.isArray(v.leanDefinitions)) return v as FrozenStatement;
  } catch { /* none */ }
  return undefined;
}

/** The frozen statement of `target` if there is one and it was frozen for the current wording. */
export function frozenFor(workDir: string, target: TexEnv): { frozen?: FrozenStatement; outdated?: FrozenStatement } {
  const f = readFrozen(workDir, target.id);
  if (!f) return {};
  return f.statementHash === shortHash(target.body) ? { frozen: f } : { outdated: f };
}

/** Build a frozen statement from an accepted Lean file. Undefined when the file has no `leanify_main`. */
export function makeFrozen(target: TexEnv, leanCode: string, backTranslation: string, fromResult: string): FrozenStatement | undefined {
  const leanStatement = extractDecl(leanCode, MAIN);
  if (!leanStatement.startsWith("theorem")) return undefined;
  return {
    version: 1, id: target.id, statementHash: shortHash(target.body), leanStatement,
    leanDefinitions: extractDefinitionChunks(leanCode), backTranslation, frozenAt: new Date().toISOString(), fromResult,
  };
}

export function writeFrozen(workDir: string, f: FrozenStatement): string {
  const file = frozenFile(workDir, f.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(f, null, 2), "utf8");
  return file;
}

export function removeFrozen(workDir: string, id: string): boolean {
  const file = frozenFile(workDir, id);
  if (!fs.existsSync(file)) return false;
  fs.unlinkSync(file);
  return true;
}

/** Ways in which `code` departs from the frozen statement (empty = it uses it). Comments and layout are ignored. */
export function frozenMismatch(code: string, f: Pick<FrozenStatement, "leanStatement" | "leanDefinitions">): string[] {
  const problems: string[] = [];
  const header = extractDecl(code, MAIN);
  if (!header) problems.push("no `theorem leanify_main` found");
  else if (normLean(header) !== normLean(f.leanStatement)) problems.push("the statement of `leanify_main` differs from the frozen statement");
  const body = normLean(code);
  for (const d of f.leanDefinitions) {
    if (!body.includes(normLean(d))) {
      const first = d.split("\n")[0].trim();
      problems.push(`the frozen definition \`${first.length > 100 ? first.slice(0, 100) + " …" : first}\` is missing or changed`);
    }
  }
  return problems;
}
