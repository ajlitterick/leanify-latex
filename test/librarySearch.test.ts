import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { buildLibraryIndex, formatHits, searchIndex, INDEX_FILE, MAX_SEARCH_LIMIT } from "../src/lean/librarySearch";
import { moduleDeclarations } from "../src/lean/librarySummary";
import { ToolHost, toolSpecs, toolNames, validateInput } from "../src/agent/toolHost";
import { librarySection } from "../src/agent/prompt";
import { loadLibrary } from "../src/pipeline";
import { mergeConfig } from "../src/config";
import { codexArgs } from "../src/agent/backends/codex";
import { antigravitySettings, ANTIGRAVITY_SETTINGS } from "../src/agent/backends/antigravity";
import { defaultConfig } from "../src/config";
import { JobFile } from "../src/agent/types";
import { LeanRunner } from "../src/lean/runner";

const BASIC = `/-!
# Good primes

Characteristics that are good for a reductive group.
-/

namespace MyLib

/-- \`p\` is good for the group. -/
def IsGoodChar (p : ℕ) : Prop := p ≠ 2

/-- Any two maximal tori are conjugate. -/
theorem maximalTori_conjugate (a b : ℕ) : a = a := rfl

private theorem hidden : True := trivial

lemma isGoodChar_three : IsGoodChar 3 := by decide

instance : Inhabited ℕ := ⟨0⟩

end MyLib

theorem _root_.Top.thing : True := trivial
`;

function makeLib(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leanify-search-"));
  fs.mkdirSync(path.join(dir, "MyLib"));
  fs.writeFileSync(path.join(dir, "MyLib", "Basic.lean"), BASIC);
  fs.writeFileSync(path.join(dir, "Drafts.lean"), "def draftThing : ℕ := 1\n");
  return dir;
}

describe("moduleDeclarations", () => {
  it("lists public declarations with qualified names, signatures, docs and lines", () => {
    const ds = moduleDeclarations("MyLib.Basic", BASIC);
    expect(ds.map((d) => d.name)).toEqual(["MyLib.IsGoodChar", "MyLib.maximalTori_conjugate", "MyLib.isGoodChar_three", "Top.thing"]);
    const good = ds[0];
    expect(good).toMatchObject({ kind: "def", signature: "(p : ℕ) : Prop", doc: "`p` is good for the group.", line: 10 });
    expect(ds[2].kind).toBe("theorem"); // lemma is reported as theorem
  });
});

describe("library index and search", () => {
  it("indexes only importable modules, with module docstrings", () => {
    const idx = buildLibraryIndex([makeLib()], ["MyLib"]);
    expect(idx.entries.some((e) => e.name === "draftThing")).toBe(false);
    expect(idx.entries.find((e) => e.kind === "module")).toMatchObject({ name: "MyLib.Basic" });
    expect(buildLibraryIndex([makeLib()], []).entries.some((e) => e.name === "draftThing")).toBe(true);
  });

  it("ranks complete matches first, name matches first and definitions before theorems", () => {
    const idx = buildLibraryIndex([makeLib()], ["MyLib"]);
    const r = searchIndex(idx, "good char");
    expect(r.hits.map((h) => h.entry.name)).toEqual(["MyLib.IsGoodChar", "MyLib.isGoodChar_three", "MyLib.Basic"]); // last: module docstring
    expect(searchIndex(idx, "conjugate tori").hits[0].entry.name).toBe("MyLib.maximalTori_conjugate");
    const partial = searchIndex(idx, "conjugate nonsense");   // one of two words: still found, marked
    expect(partial.complete).toBe(0);
    expect(partial.hits[0]).toMatchObject({ matched: 1, missing: ["nonsense"] });
    expect(searchIndex(idx, "nonsense zzz").total).toBe(0);
    expect(searchIndex(idx, "reductive").hits[0].entry.kind).toBe("module"); // matched in the module docstring
    expect(searchIndex(idx, "good", { module: "Other" }).total).toBe(0);
    expect(searchIndex(idx, "   ").total).toBe(0);
  });

  it("caps the limit and formats hits with module and line", () => {
    const idx = buildLibraryIndex([makeLib()], ["MyLib"]);
    const r = searchIndex(idx, "my", { limit: 1000 });
    expect(r.hits.length).toBeLessThanOrEqual(MAX_SEARCH_LIMIT);
    const text = formatHits("good char", searchIndex(idx, "good char", { limit: 1 }));
    expect(text).toContain("3 matches");
    expect(text).toContain("def MyLib.IsGoodChar (p : ℕ) : Prop\n  -- MyLib.Basic, line 10");
    expect(text).toContain("2 more matches");
    expect(formatHits("zzz", searchIndex(idx, "zzz"))).toMatch(/^No declaration/);
  });
});

describe("library_search tool", () => {
  const runner = {} as LeanRunner;
  const job = (librarySearch?: boolean): JobFile => ({ id: "J1", mode: "main", runner: defaultConfig.runner, contextAxioms: [], libraryImports: ["MyLib"], maxRejections: 3, librarySearch });

  it("is offered only when the job has an index", () => {
    expect(toolNames(job())).toEqual(["lean_check", "submit"]);
    expect(toolNames(job(true))).toEqual(["lean_check", "library_search", "submit"]);
    expect(toolSpecs(job(true))[1].inputSchema).toMatchObject({ required: ["query"] });
  });

  it("validates input", () => {
    expect(validateInput("library_search", { query: "x" })).toBeUndefined();
    expect(validateInput("library_search", {})).toMatch(/missing "query"/);
    expect(validateInput("library_search", { query: "x", limit: 0 })).toMatch(/limit/);
    expect(validateInput("library_search", { query: "x", module: 3 })).toMatch(/module/);
  });

  it("answers from the job directory's index, and refuses without one", async () => {
    const jobDir = fs.mkdtempSync(path.join(os.tmpdir(), "leanify-job-"));
    fs.writeFileSync(path.join(jobDir, INDEX_FILE), JSON.stringify(buildLibraryIndex([makeLib()], ["MyLib"])));
    const r = await new ToolHost(jobDir, job(true), runner).call("library_search", { query: "good char" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("MyLib.IsGoodChar");
    const off = await new ToolHost(jobDir, job(), runner).call("library_search", { query: "good char" });
    expect(off.isError).toBe(true);
    const missing = await new ToolHost(fs.mkdtempSync(path.join(os.tmpdir(), "leanify-job-")), job(true), runner).call("library_search", { query: "x" });
    expect(missing).toMatchObject({ isError: true });
  });

  it("is allowed in the agent CLIs only when offered", () => {
    const base = { jobDir: "/job", mcpServerScript: "/m.js", nodeExecutable: "node", toolTimeoutMs: 1000, cfg: defaultConfig.codex };
    expect(codexArgs(base, "/s.md")).toContain('mcp_servers.leanify.enabled_tools=["lean_check","submit"]');
    expect(codexArgs({ ...base, tools: toolNames(job(true)) }, "/s.md")).toContain('mcp_servers.leanify.enabled_tools=["lean_check","library_search","submit"]');
    expect(antigravitySettings().permissions).toEqual(ANTIGRAVITY_SETTINGS.permissions);
    expect(antigravitySettings(toolNames(job(true))).permissions.allow).toContain("mcp(leanify/library_search)");
  });
});

describe("library_search in the pipeline and prompt", () => {
  it("loadLibrary builds the index from sourceDirs and the prompt mentions the tool", () => {
    const dir = makeLib();
    const lib = loadLibrary(mergeConfig({ library: { imports: ["MyLib"], sourceDirs: [dir] } }), "/")!;
    expect(lib.index?.entries.length).toBeGreaterThan(3);
    expect(librarySection(lib)).toContain("library_search");
    expect(librarySection({ imports: ["MyLib"] })).not.toContain("library_search");
    expect(() => loadLibrary(mergeConfig({ library: { imports: ["MyLib"], sourceDirs: ["/nonexistent-leanify"] } }), "/")).toThrow(/not a folder/);
    const logs: string[] = [];
    expect(loadLibrary(mergeConfig({ library: { imports: ["Nothing"], sourceDirs: [dir] } }), "/", (s) => logs.push(s))?.index).toBeUndefined();
    expect(logs.join()).toMatch(/library_search is off/);
  });
});
