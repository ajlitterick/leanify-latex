import { describe, it, expect, vi } from "vitest";
vi.mock("vscode", () => ({}));
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { applyImportRenames, shareFileName, shareLeanFile, writeShare, shareProjectFrom, shareLakefile, lakeNames } from "../src/share";
import { spawnSync } from "child_process";
import { renderBlueprintHtml, Blueprint, BpNode, NodeStatus } from "../src/blueprint";

const result = (over: Record<string, unknown> = {}) => ({
  verdict: "certified", axioms: ["propext", "Classical.choice", "Quot.sound", "Leanify.Context.lem_a"],
  deps: [{ id: "lem:a", axiom: "Leanify.Context.lem_a", texRef: "Lemma [lem:a]", statementHash: "h" }],
  timestamp: "2026-12-17T10:00:00.000Z", leanVersion: "Lean 4\nMathlib",
  summary: "Certified. A remark with -/ inside, and /- too.",
  backTranslation: "For every group G, ...", formalisationNotes: "G is a group.",
  hypotheses: [{ lean_name: "hG", tex: "$G$ a group" }],
  leanCode: "import Mathlib\nimport Dev.Library\nimport Dev.LibraryExtra\n\ntheorem leanify_main : True := trivial",
  ...over,
}) as any;

const node = (over: Partial<BpNode> = {}): BpNode => ({
  id: "thm:b", name: "Theorem [thm:b]", short: "Theorem thm:b", kind: "theorem", role: "result", line: 20,
  proofDeferred: false, statement: "...", status: "fully_certified", detail: "fully certified", missing: [],
  result: result(), ...over,
});

const counts = (c: Partial<Record<NodeStatus, number>>) => ({
  fully_certified: 0, certified: 0, stale: 0, problem: 0, literature: 0, computation: 0, beyond_library: 0,
  false: 0, failed: 0, disputed: 0, unchecked: 0, definition: 0, ...c,
});

describe("leanify share", () => {
  it("renames only whole imported module names", () => {
    const out = applyImportRenames("import Dev.Library\nimport Dev.LibraryExtra\nimport Mathlib", [["Dev.Library", "Pub.Library"]]);
    expect(out).toBe("import Pub.Library\nimport Dev.LibraryExtra\nimport Mathlib");
  });

  it("writes a header in plain mathematics and keeps the comment closed", () => {
    const text = shareLeanFile(node(), "paper.tex", { renameImports: [["Dev.Library", "Pub.Library"]] })!;
    expect(text.startsWith("/-\nTheorem [thm:b], paper.tex line 20\nStatus: fully certified\n")).toBe(true);
    expect(text).toContain("Assumes these results from the paper (as Lean axioms): Lemma [lem:a]");
    expect(text).toContain("The Lean statement, read back into mathematics:\nFor every group G, ...");
    expect(text).toContain("  hG: $G$ a group");
    // The only comment delimiters are the header's own.
    expect(text.match(/\/-/g)!.length).toBe(1);
    expect(text.match(/-\//g)!.length).toBe(1);
    expect(text).toContain("import Pub.Library\nimport Dev.LibraryExtra");
    expect(text.trimEnd().endsWith("#print axioms leanify_main")).toBe(true);
  });

  it("gives no file for an unformalisable result (its code is a stand-in)", () => {
    expect(shareLeanFile(node({ result: result({ verdict: "unformalisable" }) }), "paper.tex")).toBeUndefined();
    expect(shareLeanFile(node({ result: undefined, status: "unchecked" }), "paper.tex")).toBeUndefined();
  });

  it("names files after labels, without clashes", () => {
    const taken = new Set<string>();
    expect(shareFileName(node({ name: "Lemma [lem:x-y]" }), taken)).toBe("lem_x-y.lean");
    expect(shareFileName(node({ name: "Lemma [lem_x-y]", line: 7 }), taken)).toBe("lem_x-y_L7.lean");
    expect(shareFileName(node({ name: "Remark", line: 9 }), taken)).toBe("line9.lean");
  });

  it("writes the folder: blueprint, Lean files, index and README", () => {
    const bp: Blueprint = {
      file: "paper.tex",
      nodes: [node(), node({ id: "thm:c", name: "Theorem [thm:c]", line: 30, status: "failed", detail: "could not formalise", result: result({ verdict: "unformalisable" }) })],
      edges: [{ from: "thm:b", to: "thm:c", cited: true, lean: false, statement: false }],
      counts: counts({ fully_certified: 1, failed: 1 }),
    };
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lfy-share-")), "out");
    const s = writeShare(bp, "/x/paper.tex", dir);
    expect(fs.readdirSync(path.join(dir, "lean")).sort()).toEqual(["index.json", "thm_b.lean"]);
    const index = JSON.parse(fs.readFileSync(path.join(dir, "lean", "index.json"), "utf8"));
    expect(index.map((e: any) => [e.label, e.status, e.file])).toEqual([["thm:b", "fully certified", "thm_b.lean"], ["thm:c", "could not formalise", undefined]]);
    const readme = fs.readFileSync(path.join(dir, "README.md"), "utf8");
    expect(readme).toContain("Of the 2 results: 1 fully certified, 1 could not formalise.");
    expect(readme).toContain("1 Lean file, one per result");
    expect(fs.existsSync(path.join(dir, "blueprint.html"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "blueprint.dot"))).toBe(true);
    expect(s.leanFiles).toHaveLength(1);
    expect(() => writeShare(bp, "/x/paper.tex", dir)).toThrow(/not empty/);
  });

  it("pins the shared lean/ folder to the checking project's library commit and toolchain", () => {
    const lib = fs.mkdtempSync(path.join(os.tmpdir(), "lfy-lib-"));
    fs.writeFileSync(path.join(lib, "lean-toolchain"), "leanprover/lean4:v9.9.9\n");
    fs.writeFileSync(path.join(lib, "lakefile.toml"), 'name = "myLib"\nversion = "0.1.0"\n\n[[require]]\nname = "mathlib"\nscope = "leanprover-community"\n\n[[lean_lib]]\nname = "MyLib"\n');
    const g = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: lib, encoding: "utf8" });
    g("init", "-q"); g("add", "."); g("commit", "-qm", "init");
    const rev = g("rev-parse", "HEAD").stdout.trim();
    const p = shareProjectFrom(lib, "https://example.invalid/my-lib");
    expect(p.toolchain).toBe("leanprover/lean4:v9.9.9");
    expect(p.library).toEqual({ name: "myLib", url: "https://example.invalid/my-lib", rev, libs: ["MyLib"] });
    expect(p.warnings.join(" ")).toMatch(/not on any remote branch/);
    expect(shareLakefile(p)).toContain(`name = "myLib"\ngit = "https://example.invalid/my-lib"\nrev = "${rev}"`);

    const bp: Blueprint = { file: "paper.tex", nodes: [node()], edges: [], counts: counts({ fully_certified: 1 }) };
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lfy-share-")), "out");
    writeShare(bp, "/x/paper.tex", dir, { libraryUrl: p.library!.url, project: p });
    expect(fs.readFileSync(path.join(dir, "lean", "lean-toolchain"), "utf8")).toBe("leanprover/lean4:v9.9.9\n");
    expect(fs.existsSync(path.join(dir, "lean", "lakefile.toml"))).toBe(true);
    const readme = fs.readFileSync(path.join(dir, "README.md"), "utf8");
    expect(readme).toContain("lake exe cache get");
    expect(readme).toContain("lake build MyLib");
    expect(readme).toContain(rev.slice(0, 7));
    expect(lakeNames(lib)).toEqual({ name: "myLib", libs: ["MyLib"] });
  }, 30_000); // runs several `git` processes, which are slow on Windows under a full-suite run

  it("prints the whole graph rather than the scrolled window", () => {
    const bp: Blueprint = { file: "p.tex", nodes: [node()], edges: [], counts: counts({ fully_certified: 1 }) };
    const htmlText = renderBlueprintHtml(bp, { interactive: false });
    const print = htmlText.slice(htmlText.indexOf("@media print"));
    expect(print).toContain("#wrap { overflow: visible; max-height: none;");
    expect(print).toContain("#graph { width: 100%; height: auto;");
  });
});
