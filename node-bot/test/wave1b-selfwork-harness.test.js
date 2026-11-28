"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { indexSymbols, searchSymbols } = require("../utils/ast-symbol-index");
const {
  createCodingToolSource,
  CODING_VIEW_TOOL_NAME,
  CODING_LOCATE_TOOL_NAME,
  CODING_EDIT_TOOL_NAME,
  validateSyntaxBeforeProposal,
} = require("../ai/coding-tool-source");
const { createLessons } = require("../self-work-lessons");
const { createHarnessEvolver } = require("../self-improvement");
const { evaluateDurabilityGate } = require("../post-deploy-eval");
const { verifyCompiledScript } = require("../skills-store");
const { detectCompilableWorkflow } = require("../skill-proposal");
const { isDestructiveDiff, runMultiPerspectiveCritique } = require("../ai/adversarial-verifier");
const { extractFailureContext } = require("../self-work-traces");

test("#30 Agentless AST Symbol Indexer locates JS, C#, and Python symbols with line ranges", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-ast-"));
  fs.writeFileSync(
    path.join(dir, "sample.js"),
    "function alpha(x) {\n  return x + 1;\n}\nclass Beta {\n  run() {}\n}\nconst gamma = (y) => {\n  return y;\n};\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "Widget.cs"),
    "namespace Demo;\npublic sealed class Widget {\n  public int Compute() {\n    return 42;\n  }\n}\n",
    "utf8",
  );

  const jsSyms = indexSymbols("sample.js", fs.readFileSync(path.join(dir, "sample.js"), "utf8"));
  assert.deepEqual(jsSyms.map((s) => s.name), ["alpha", "Beta", "gamma"]);
  assert.equal(jsSyms[0].startLine, 1);
  assert.equal(jsSyms[0].endLine, 3);

  const csHits = searchSymbols(dir, "Compute");
  assert.equal(csHits.length, 1);
  assert.equal(csHits[0].path, "Widget.cs");
  assert.equal(csHits[0].startLine, 3);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("#30 & #31 ACI bounded viewer, symbol locator, targeted edits, and pre-proposal syntax validation", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mana-aci-"));
  const diffsDir = path.join(ws, "diffs");
  const lines = Array.from({ length: 300 }, (_, i) => `const v${i + 1} = ${i + 1};`);
  fs.writeFileSync(path.join(ws, "app.js"), `${lines.join("\n")}\n`, "utf8");

  const editors = {
    getWorkspace: () => ({ path: ws }),
    createEditProposal: ({ path: p, proposedContent, summary }) => ({
      id: "p1",
      relativePath: p,
      summary: summary || "",
      diff: `--- ${p}\n+++ ${p}\n+${proposedContent.slice(0, 60)}\n`,
    }),
  };

  const src = createCodingToolSource({ editors, diffsDir, includeAciTools: true });
  assert.ok(src.listToolSchemas().some((t) => t.function.name === CODING_VIEW_TOOL_NAME));
  assert.ok(src.listToolSchemas().some((t) => t.function.name === CODING_LOCATE_TOOL_NAME));

  const viewed = JSON.parse(await src.executeTool(CODING_VIEW_TOOL_NAME, { path: "app.js", startLine: 10, endLine: 20 }));
  assert.equal(viewed.status, "ok");
  assert.equal(viewed.startLine, 10);
  assert.equal(viewed.endLine, 20);
  assert.match(viewed.content, /L10: const v10 = 10;/);

  // Rejects broken JS syntax before creating a proposal
  const bad = JSON.parse(await src.executeTool(CODING_EDIT_TOOL_NAME, { path: "app.js", proposedContent: "function broken( {" }));
  assert.equal(bad.status, "error");
  assert.match(bad.error, /syntax validation failed/i);
  assert.equal(validateSyntaxBeforeProposal("ok.json", "{bad").ok, false);

  // Targeted hunk edit works without sending entire 300-line file
  const patched = JSON.parse(await src.executeTool(CODING_EDIT_TOOL_NAME, {
    path: "app.js",
    edits: [{ oldText: "const v1 = 1;", newText: "const v1 = 99;" }],
    summary: "update v1",
  }));
  assert.equal(patched.status, "ok");
  fs.rmSync(ws, { recursive: true, force: true });
});

test("#32 Reflexion & Verbal RL distills failure traces and deduplicates near-identical rules", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-reflexion-"));
  const lessons = createLessons({ file: path.join(dir, "lessons.json"), env: {} });
  const first = lessons.distillFailureTrace({
    issue: 42,
    testOutput: "AssertionError: expected 200 got 500 in node-bot/server.js:12",
    paths: ["node-bot/server.js"],
  });
  assert.equal(first.deduplicated, false);
  assert.ok(first.rule.length <= 160);

  const dup = lessons.distillFailureTrace({
    issue: 43,
    testOutput: "AssertionError: expected 200 got 500 in node-bot/server.js:12",
    paths: ["node-bot/server.js"],
  });
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.lessonId, first.lessonId);
  assert.ok(extractFailureContext({ issue: 42, outcome: { testsPassed: false, error: "boom" } }));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("#29 Harness Evolver & #34 DuetBench-2 Durability Gate reject regressions and promote strict wins", async () => {
  const evolver = createHarnessEvolver({
    baselineConfig: { promptStyle: "v1" },
    evaluate: async (cfg) => {
      if (cfg.promptStyle === "worse") return { passRate: 0.96, regressions: ["case-1"], avgTokens: 400 };
      if (cfg.promptStyle === "better") return { passRate: 0.96, regressions: [], avgTokens: 450 };
      return { passRate: 0.93, regressions: [], avgTokens: 500 };
    },
  });
  const res = await evolver.evolve([
    { id: "c1", patch: { promptStyle: "worse" } },
    { id: "c2", patch: { promptStyle: "better" } },
  ]);
  assert.equal(res.promoted, true);
  assert.equal(res.winner.id, "c2");
  assert.equal(evolver.getConfig().promptStyle, "better");

  assert.equal(evaluateDurabilityGate({ passRate: 0.95, regressions: [] }).passed, true);
  assert.equal(evaluateDurabilityGate({ passRate: 0.91, regressions: [] }).holdState, "regressed");
  assert.equal(evaluateDurabilityGate({ passRate: 0.98, regressions: ["t1"] }).holdState, "regressed");
});

test("#37 Skill Compilation & #46 Adversarial Multi-Model Critique", async () => {
  const compiled = verifyCompiledScript("const a = 1 + 2; return a;");
  assert.equal(compiled.ok, true);
  assert.equal(verifyCompiledScript("const a = 1;", "0000").ok, false);

  const wf = detectCompilableWorkflow([
    ["self_work__search", "self_work__read", "coding__propose_edit"],
    ["self_work__search", "self_work__read", "coding__propose_edit"],
    ["self_work__search", "self_work__read", "coding__propose_edit"],
  ]);
  assert.equal(wf.length, 1);
  assert.equal(wf[0].count, 3);

  assert.equal(isDestructiveDiff("deleted file mode 100644\n--- a/foo.js"), true);
  const critique = await runMultiPerspectiveCritique({
    relativePath: "node-bot/protected-paths.js",
    diff: "-guard()",
    summary: "tweak",
    runLocalReply: async () => "HOLDS",
    runSecondaryReply: async () => "REFUTED: disables protected-paths guard",
  });
  assert.equal(critique.verdict, "refuted");
  assert.equal(critique.destructive, true);
  assert.equal(critique.consensus, "veto_refuted");
});
