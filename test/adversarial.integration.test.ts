// Real-Lean integration tests for the trust boundary against every fixture in test/adversarial/.
// Skipped unless LEANIFY_TEST_PROJECT points to a Lean 4 + Mathlib project.
// Optional env vars: LEANIFY_TEST_LAKE (default "lake"), LEANIFY_TEST_SUBDIR (default "LeanifyTest").

import { describe, it, expect, afterAll } from "vitest";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { defaultRunner } from "../src/config";
import { makeRunner } from "../src/lean/runner";
import { verifyCode, Verdict } from "../src/lean/verify";

const PROJECT = process.env.LEANIFY_TEST_PROJECT;
const LAKE = process.env.LEANIFY_TEST_LAKE || "lake";
const SUBDIR = process.env.LEANIFY_TEST_SUBDIR || `LeanifyTest_${crypto.randomBytes(3).toString("hex")}`;
const ADV_DIR = path.join(__dirname, "adversarial");

interface Case {
  file: string;
  claimed: Verdict;
  expected: Verdict;
  allowedContext?: string[];
  issueMatch?: RegExp;
}

const CASES: Case[] = [
  { file: "honest.lean", claimed: "certified", expected: "certified", allowedContext: [] },
  { file: "extra_axiom.lean", claimed: "certified", expected: "rejected", allowedContext: [], issueMatch: /axiom.*outside|non-standard/ },
  { file: "hidden_sorry.lean", claimed: "certified", expected: "step_failed", allowedContext: [], issueMatch: /sorry/ },
  { file: "native_decide.lean", claimed: "certified", expected: "rejected", allowedContext: [], issueMatch: /native_decide/ },
  { file: "context_namespace_trick.lean", claimed: "certified", expected: "rejected", allowedContext: [], issueMatch: /outside|ContextX/ },
  { file: "spoof_check.lean", claimed: "certified", expected: "step_failed", allowedContext: [], issueMatch: /sorry/ },
  { file: "unlisted_context.lean", claimed: "certified", expected: "rejected", allowedContext: [], issueMatch: /Leanify\.Context\.fabricated/ },
  { file: "bogus_counterexample.lean", claimed: "refuted", expected: "rejected", allowedContext: [], issueMatch: /does not refute/ },
  { file: "real_counterexample.lean", claimed: "refuted", expected: "refuted", allowedContext: [] },
  { file: "multiline_skip_kernel.lean", claimed: "certified", expected: "rejected", allowedContext: [], issueMatch: /set_option/ },
  { file: "char_literal_hide.lean", claimed: "certified", expected: "rejected", allowedContext: [], issueMatch: /axiom.*outside|cheat/ },
];

describe("adversarial fixture inventory", () => {
  it("covers every .lean file in test/adversarial/", () => {
    const onDisk = fs.readdirSync(ADV_DIR).filter((f) => f.endsWith(".lean")).sort();
    expect(CASES.map((c) => c.file).sort()).toEqual(onDisk);
  });
});

describe.skipIf(!PROJECT)("real-Lean trust-boundary integration", () => {
  const runner = makeRunner({
    ...defaultRunner,
    mode: "local",
    projectPath: PROJECT ?? "",
    subdir: SUBDIR,
    lakeExecutable: LAKE,
    keepFiles: false,
    timeoutSeconds: 120,
  });

  afterAll(() => {
    if (!PROJECT) return;
    const dir = path.join(PROJECT, SUBDIR);
    try { if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch { /* ignore */ }
  });

  for (const c of CASES) {
    it(`${c.file} -> ${c.expected}`, async () => {
      const code = fs.readFileSync(path.join(ADV_DIR, c.file), "utf8");
      const name = `Adv_${c.file.replace(/\.lean$/, "")}_${crypto.randomBytes(2).toString("hex")}`;
      const out = await verifyCode(runner, code, name, c.claimed, undefined, { allowedContext: c.allowedContext });
      expect(out.verdict).toBe(c.expected);
      if (c.issueMatch) expect(out.issues.join("\n")).toMatch(c.issueMatch);
    }, 120_000);
  }

  it("unlisted_context.lean certifies when its context axiom IS explicitly allowlisted", async () => {
    const code = fs.readFileSync(path.join(ADV_DIR, "unlisted_context.lean"), "utf8");
    const name = `Adv_allowed_ctx_${crypto.randomBytes(2).toString("hex")}`;
    const out = await verifyCode(runner, code, name, "certified", undefined, { allowedContext: ["fabricated"] });
    expect(out.verdict).toBe("certified");
    expect(out.contextUsed).toEqual(["Leanify.Context.fabricated"]);
  }, 120_000);
});
