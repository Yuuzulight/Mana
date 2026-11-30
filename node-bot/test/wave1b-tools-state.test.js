"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { buildDeferredToolPolicy, TOOLS_SEARCH_NAME } = require("../ai/tool-source");
const { compactToolResult, createWorkingStateTracker } = require("../ai/tool-context-guard");
const { createDeepThinkingState, createDeepThinkingToolSource } = require("../ai/deep-thinking-tool-source");
const { applyBudgetForcing } = require("../ai/sampler-presets");
const { scoreTaskComplexity, selectCostOptimalTier } = require("../ai/local-ai");
const { createApiSpending, computeIntelligencePerDollar } = require("../api-spending");

function fakeSource(prefix, defs) {
  return {
    listToolSchemas: () =>
      defs.map(([name, description]) => ({
        type: "function",
        function: {
          name: `${prefix}${name}`,
          description,
          parameters: { type: "object", properties: { q: { type: "string" } } },
        },
      })),
    isKnownToolName: (n) => n.startsWith(prefix),
    executeTool: async (n, args) => JSON.stringify({ ok: true, tool: n, args }),
  };
}

test("#28 Deferred Tool Loading cuts initial schemas and activates matched domain tools via tools__search", async () => {
  const base = { tools: [], isKnownTool: () => false, executeTool: async () => "{}" };
  const sources = [
    fakeSource("memory__", [["remember", "Save a fact"], ["recall", "Recall a fact"]]),
    fakeSource("session_search__", [["query", "Search past chats"]]),
    fakeSource("expression__", [["set", "Set expression"]]),
    fakeSource("capabilities__", [["inventory", "List capabilities"]]),
    fakeSource("email__", [["recent", "Recent emails"], ["search", "Search emails"], ["read", "Read email"]]),
    fakeSource("calendar__", [["events", "List calendar events"], ["add_event", "Add calendar event"]]),
    fakeSource("desktop__", [["media", "Media keys"], ["set_volume", "Volume"], ["open_app", "Open app"], ["focus_app", "Focus app"], ["list_audio_outputs", "Audio outputs"], ["set_audio_output", "Set audio"], ["list_folder", "List folder"], ["move_files", "Move files"]]),
    fakeSource("analysis__", [["run_python", "Run python data analysis"]]),
  ];

  const deferred = await buildDeferredToolPolicy(base, sources, { queryText: "hey how was your day?", enabled: true });
  // Only core (5) + tools__search (1) = 6 out of 19 total schemas!
  assert.equal(deferred.tools.length, 6);
  assert.equal(deferred.deferredCatalogSize, 19);
  assert.ok(deferred.tools.some((t) => t.function.name === TOOLS_SEARCH_NAME));
  assert.equal(deferred.isKnownTool("desktop__set_volume"), true);

  // Dynamic search activates matching schemas into policy.tools
  const res = JSON.parse(await deferred.executeTool(TOOLS_SEARCH_NAME, { query: "calendar events", limit: 3 }));
  assert.equal(res.ok, true);
  assert.ok(res.newlyActivated.includes("calendar__events"));
  assert.ok(deferred.tools.some((t) => t.function.name === "calendar__events"));

  // Intent pre-matching surfaces domain tools on turn 1 when query clearly asks
  const intentMatched = await buildDeferredToolPolicy(base, sources, { queryText: "check my calendar schedule tomorrow", enabled: true });
  assert.ok(intentMatched.tools.some((t) => t.function.name === "calendar__events"));
});

test("#38 Modular Working State compacts verbose raw tool dumps into bounded state cards", () => {
  const tracker = createWorkingStateTracker({ maxEntries: 3, maxResultChars: 500 });
  const verbose = JSON.stringify({
    status: "ok",
    file: "node-bot/ai/chat-reply.js",
    lines: Array.from({ length: 100 }, (_, i) => `line ${i}: detailed output`).join("\n"),
  });
  const res = tracker.record("coding__view_file", verbose);
  assert.equal(res.compacted, true);
  assert.ok(res.text.length <= 500);
  assert.match(res.text, /\[STATE CARD coding__view_file/);
  assert.ok(res.summary.pathsTouched.includes("node-bot/ai/chat-reply.js"));

  const short = compactToolResult("memory__remember", '{"ok":true}', { maxChars: 500 });
  assert.equal(short.compacted, false);
});

test("#42 s1 Test-Time Budget Forcing: deep_thinking__set tracks options and applyBudgetForcing injects Wait up to cap", async () => {
  const state = createDeepThinkingState();
  let captured = null;
  const src = createDeepThinkingToolSource({
    onSet: (on, opts) => {
      captured = { on, opts };
      state.set("s1", on, opts);
    },
  });
  const out = JSON.parse(await src.executeTool("deep_thinking__set", { on: true, budget_forcing: true, revisions: 2 }));
  assert.equal(out.budgetForcing, true);
  assert.equal(captured.opts.revisions, 2);
  assert.deepEqual(state.getOptions("s1"), { budgetForcing: true, revisions: 2 });

  const forced = await applyBudgetForcing({
    initialThinking: "Step 1: check x.",
    minThinkingTokens: 200,
    maxRevisions: 2,
    continueThinking: async (_prefix, rev) => `Revision ${rev} verified.`,
  });
  assert.equal(forced.revisionsUsed, 2);
  assert.match(forced.thinking, /Wait, let me double-check that step\./);
});

test("#49 Muse Ember Routing enforces localOnly, gaming lock, and daily budget cap", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-w1b-spend-"));
  const spending = createApiSpending({ file: path.join(dir, "spend.json"), now: () => new Date("2026-11-29T12:00:00Z") });
  spending.record({ model: "deepseek-flash", use: "self-work", usage: { prompt_tokens: 100000, completion_tokens: 10000 } });
  assert.ok(spending.budgetRemaining(2.0) > 1.9);

  const comp = scoreTaskComplexity({ text: "Refactor multi-file race condition", mode: "coding", toolCount: 5 });
  assert.ok(comp.score >= 0.7);

  const gamingTier = selectCostOptimalTier({ complexity: comp, isGaming: true, localOnly: false });
  assert.equal(gamingTier.tier, "local:gaming-4b");

  const localTier = selectCostOptimalTier({ complexity: comp, localOnly: true, isGaming: false });
  assert.equal(localTier.costUsdPer1M, 0);

  const escalated = selectCostOptimalTier({
    complexity: 0.87,
    localFailed: true,
    localOnly: false,
    isGaming: false,
    spendingSummary: spending.summary(),
    dailyBudgetUsd: 2.0,
  });
  assert.equal(escalated.tier, "remote:deepseek-flash");

  const escalatedPro = selectCostOptimalTier({
    complexity: 0.92,
    localFailed: true,
    localOnly: false,
    isGaming: false,
    spendingSummary: spending.summary(),
    dailyBudgetUsd: 2.0,
  });
  assert.equal(escalatedPro.tier, "remote:deepseek-v4-pro");

  const ipd = computeIntelligencePerDollar({ mergedPrs: 4, usdSpent: 0.5, passRate: 0.95 });
  assert.equal(ipd.costPerMergedPr, 0.125);
  fs.rmSync(dir, { recursive: true, force: true });
});
