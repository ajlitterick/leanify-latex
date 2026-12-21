import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { mergeConfig, configProblem, libraryImportProblem } from "../src/config";
import { librarySection, buildTask } from "../src/agent/prompt";
import { loadLibrary, MAX_LIBRARY_SUMMARY, resolveSummaryPath } from "../src/pipeline";
import { summariseModule, summariseLibrary } from "../src/lean/librarySummary";
import { verifyCode } from "../src/lean/verify";
import { LeanRunner, CheckResult } from "../src/lean/runner";
import { parseTex } from "../src/tex/parse";

const withProject = { runner: { projectPath: "/p" } };

describe("library config", () => {
  it("defaults to no library and validates entries", () => {
    expect(mergeConfig({}).library).toEqual({ imports: [], summaryFile: "", sourceDirs: [] });
    const c = mergeConfig({ library: { imports: [" MyLib ", "", "Other.Sub"], summaryFile: "lib.md", sourceDirs: [" ~/lib ", ""] } });
    expect(c.library).toEqual({ imports: ["MyLib", "Other.Sub"], summaryFile: "lib.md", sourceDirs: ["~/lib"] });
    expect(mergeConfig({ library: { imports: "MyLib" } }).library.imports).toEqual([]);
  });

  it("refuses module names that are malformed or cover Leanify's own files", () => {
    expect(libraryImportProblem("Workbench.CompleteReducibility")).toBeUndefined();
    expect(libraryImportProblem("My Lib")).toMatch(/not a Lean module name/);
    expect(libraryImportProblem("J20261214_1200")).toMatch(/reserved/);
    expect(libraryImportProblem("LeanifyVerify_abc")).toMatch(/reserved/);
    expect(configProblem(mergeConfig({ ...withProject, library: { imports: ["Bad Name"] } }), {})?.message).toMatch(/not a Lean module name/);
    expect(configProblem(mergeConfig({ ...withProject, library: { imports: ["MyLib"] } }), {})).toBeUndefined();
  });
});

describe("library prompt", () => {
  it("is empty without imports and lists the imports and summary otherwise", () => {
    expect(librarySection(undefined)).toBe("");
    expect(librarySection({ imports: [] })).toBe("");
    const s = librarySection({ imports: ["MyLib"], summary: "## `MyLib.Basic`\ndef MyLib.foo : ℕ" });
    expect(s).toContain("import Mathlib\nimport MyLib");
    expect(s).toContain("def MyLib.foo");
    expect(librarySection({ imports: ["MyLib"] })).toMatch(/No summary/);
  });

  it("goes into the task", () => {
    const tex = "\\begin{lemma}\\label{l}$1=1$.\\end{lemma}\n\\begin{proof}Clear.\\end{proof}\n";
    const doc = parseTex(tex);
    const task = buildTask({ texText: tex, texFile: "a.tex", doc, target: doc.envs[0], axioms: [], leanVersion: "v", library: { imports: ["MyLib"] } });
    expect(task).toContain("## The author's Lean library");
    expect(buildTask({ texText: tex, texFile: "a.tex", doc, target: doc.envs[0], axioms: [], leanVersion: "v" })).not.toContain("author's Lean library");
  });
});

describe("loadLibrary", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "leanify-lib-"));

  it("reads the summary relative to the .tex folder and truncates long ones", () => {
    fs.writeFileSync(path.join(tmp, "lib.md"), "summary text\n");
    const cfg = mergeConfig({ library: { imports: ["MyLib"], summaryFile: "lib.md" } });
    expect(loadLibrary(cfg, tmp)).toEqual({ imports: ["MyLib"], summary: "summary text" });
    fs.writeFileSync(path.join(tmp, "big.md"), "x".repeat(MAX_LIBRARY_SUMMARY + 10));
    const logs: string[] = [];
    const big = loadLibrary(mergeConfig({ library: { imports: ["MyLib"], summaryFile: "big.md" } }), tmp, (s) => logs.push(s));
    expect(big!.summary!.length).toBeLessThan(MAX_LIBRARY_SUMMARY + 100);
    expect(big!.summary).toMatch(/truncated/);
    expect(logs.join()).toMatch(/only the first/);
  });

  it("is undefined without imports, and a missing summary file is an error", () => {
    expect(loadLibrary(mergeConfig({ library: { summaryFile: "lib.md" } }), tmp)).toBeUndefined();
    expect(() => loadLibrary(mergeConfig({ library: { imports: ["MyLib"], summaryFile: "nope.md" } }), tmp)).toThrow(/summaryFile/);
    expect(resolveSummaryPath("~/x.md", "/a")).toBe(path.join(os.homedir(), "x.md"));
    // An absolute path stays itself (on Windows `/abs` is resolved against the current drive).
    expect(resolveSummaryPath("/abs/x.md", "/a")).toBe(path.resolve("/abs/x.md"));
    // `~\x.md` is home on Windows only; on POSIX a backslash is an ordinary file-name character.
    if (path.sep === "\\") expect(resolveSummaryPath("~\\x.md", "/a")).toBe(path.join(os.homedir(), "x.md"));
    else expect(resolveSummaryPath("~\\x.md", "/a")).toBe(path.resolve("/a", "~\\x.md"));
  });
});

describe("verifyCode with library imports", () => {
  const runner: LeanRunner = {
    describe: () => "fake", versionInfo: async () => "fake",
    check: async (code: string): Promise<CheckResult> => {
      const line = code.split("\n").findIndex((l) => l.includes("#print axioms _root_.leanify_main")) + 1;
      return { exitCode: 0, timedOut: false, output: "", relPath: "x.lean", seconds: 0,
        diagnostics: [{ severity: "info", line, col: 0, message: "'leanify_main' depends on axioms: [propext]" }] };
    },
  };
  const code = "import Mathlib\nimport MyLib.Basic\ntheorem leanify_main : True := MyLib.trivial\n";
  it("certifies only when the import is allowed", async () => {
    expect((await verifyCode(runner, code, "t", "certified")).verdict).toBe("rejected");
    expect((await verifyCode(runner, code, "t", "certified", undefined, { allowedImports: ["MyLib"] })).verdict).toBe("certified");
  });
});

const SRC = `import Mathlib

/-!
# Basic notions

Module doc.
-/

open CategoryTheory

namespace MyLib

variable (G : Type*) [Group G]

/-- A subgroup is *small* if it is trivial. -/
def IsSmall (H : Subgroup G) : Prop := H = ⊥

/-- Bundled pairs. -/
structure Pair where
  a : ℕ
  b : ℕ

@[simp]
theorem isSmall_bot : IsSmall G ⊥ := rfl

private lemma helper : True := trivial

namespace Sub
lemma deep (n : ℕ) : n = n := by
  rfl
end Sub

end MyLib

theorem _root_.top_level : True := trivial

notation "𝟚" => (2 : ℕ)
`;

describe("library summary", () => {
  it("lists public declarations with qualified names, docs, variables and opens", () => {
    const m = summariseModule("MyLib.Basic", SRC);
    expect(m.doc).toMatch(/# Basic notions/);
    const text = m.lines.join("\n");
    expect(text).toContain("open CategoryTheory");
    expect(text).toContain("variable (G : Type*) [Group G]");
    expect(text).toContain("/-- A subgroup is *small* if it is trivial. -/\ndef MyLib.IsSmall (H : Subgroup G) : Prop");
    expect(text).toContain("structure MyLib.Pair where a : ℕ b : ℕ");
    expect(text).toContain("theorem MyLib.isSmall_bot : IsSmall G ⊥");
    expect(text).toContain("theorem MyLib.Sub.deep (n : ℕ) : n = n");
    expect(text).toContain("theorem top_level : True");
    expect(text).toContain('notation "𝟚" => (2 : ℕ)');
    expect(text).not.toContain("helper");
    expect(text).not.toContain("rfl");
    expect(m.decls).toBe(5);
  });

  it("can leave out theorems or list them by name only", () => {
    expect(summariseModule("M", SRC, { theorems: false }).lines.join("\n")).not.toContain("theorem");
    const b = summariseModule("M", SRC, { brief: true });
    expect(b.theoremNames).toEqual(["MyLib.isSmall_bot", "MyLib.Sub.deep", "top_level"]);
    expect(b.lines.join("\n")).not.toContain("theorem");
  });

  it("summarises a folder, filtered by root module", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leanify-libsrc-"));
    fs.mkdirSync(path.join(dir, "MyLib"));
    fs.mkdirSync(path.join(dir, ".lake"));
    fs.writeFileSync(path.join(dir, "MyLib", "Basic.lean"), SRC);
    fs.writeFileSync(path.join(dir, "Other.lean"), "def other : ℕ := 1\n");
    fs.writeFileSync(path.join(dir, ".lake", "Junk.lean"), "def junk : ℕ := 1\n");
    fs.writeFileSync(path.join(dir, "lakefile.lean"), "def lakeThing : ℕ := 1\n");
    const all = summariseLibrary(dir);
    expect(all.markdown).toContain("## `MyLib.Basic`");
    expect(all.markdown).toContain("def other");
    expect(all.markdown).not.toMatch(/junk|lakeThing/);
    const only = summariseLibrary(dir, { roots: ["MyLib"] });
    expect(only.markdown).not.toContain("def other");
    expect(only.modules).toBe(1);
  });
});
