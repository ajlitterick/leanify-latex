import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { html, raw, joinHtml } from "../src/util/html";
import { validateCachedResult, validateSubmission, validateVerification } from "../src/util/validate";
import { configProblem, defaultConfig, mergeConfig } from "../src/config";
import { cacheKey, lookup } from "../src/cache";
import { parseTex } from "../src/tex/parse";

describe("auto-escaping html template", () => {
  it("escapes all interpolated values unless wrapped in raw()", () => {
    const evil = '<script>alert("x")</script>&\'';
    const out = html`<p title="${evil}">${evil}</p>${raw("<b>ok</b>")}`.value;
    expect(out).toBe('<p title="&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;">&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;</p><b>ok</b>');
    expect(joinHtml([html`<i>a</i>`, "<b/>"], ", ").value).toBe("<i>a</i>, &lt;b/&gt;");
  });
});

describe("disk JSON validation", () => {
  it("rejects corrupt or malformed cache files instead of casting them", () => {
    const doc = parseTex("\\begin{theorem}\\label{t}\nX.\n\\end{theorem}");
    const target = doc.byLabel.get("t")!;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leanify-corrupt-"));
    // Missing required arrays / invalid verdict
    fs.writeFileSync(path.join(dir, cacheKey(doc, target) + ".json"), JSON.stringify({ version: 2, verdict: "certified" }), "utf8");
    expect(lookup(dir, doc, target).kind).toBe("miss");
    expect(validateCachedResult({ version: 2, verdict: "bogus" })).toBeUndefined();
    expect(validateVerification({ verdict: "certified", axioms: [123], contextUsed: [], issues: [] })).toBeUndefined();
    expect(validateSubmission({ verdict: "certified", lean_code: 42 })).toBeUndefined();
  });

  it("validates partial config fields in mergeConfig", () => {
    const cfg = mergeConfig({
      runner: { mode: "bogus", timeoutSeconds: -5, sshOptions: [123] },
      agent: { provider: "unknown", maxTurns: "lots" },
      anthropic: { effort: "ultra" },
      openai: { preset: "nonexistent", maxTokens: -10 },
      explore: "yes",
    });
    expect(cfg.runner.mode).toBe("local");
    expect(cfg.runner.timeoutSeconds).toBe(1);
    expect(cfg.runner.sshOptions).toContain("BatchMode=yes");
    expect(cfg.agent.provider).toBe("claude-code");
    expect(cfg.agent.maxTurns).toBe(60);
    expect(cfg.anthropic.effort).toBe("high");
    expect(cfg.openai.preset).toBe("openai");
    expect(cfg.openai.maxTokens).toBe(0);
    expect(cfg.explore).toBe(false);
  });

  it("reports structured configProblem areas", () => {
    expect(configProblem(defaultConfig, {})?.area).toBe("runner");
    const withRunner = { ...defaultConfig, runner: { ...defaultConfig.runner, projectPath: "/p" }, agent: { ...defaultConfig.agent, provider: "openai" as const } };
    expect(configProblem(withRunner, {})?.area).toBe("provider");
  });
});
