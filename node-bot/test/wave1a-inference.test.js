"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createLlamaServerRuntime } = require("../ai/llama-server-runtime");
const {
  computeExactVramBudget,
  planQuantMixForBudget,
  validateStateVramBudget,
} = require("../model-management");
const {
  recordPromptComposition,
  finalizePromptComposition,
  resetPromptCompositionReport,
  hashStaticPrefix,
} = require("../prompt-composition-report");
const { createLessons } = require("../self-work-lessons");
const { createApprovalGate } = require("../approval-gate");
const { sanitizeCodingPrompt } = require("../utils/prompt-hygiene");
const { sanitizeCodingContext } = require("../ai/coding-session");

test("#1 Context Lookup Speculation: coding profile emits --spec-type ngram and optional tuning flags", () => {
  const supported = new Set([
    "--load-mode",
    "--cache-ram",
    "--cache-reuse",
    "--slot-prompt-similarity",
    "--spec-ngram-mod-n-min",
    "--spec-ngram-mod-n-max",
    "--spec-ngram-mod-n-match",
  ]);
  const runtime = createLlamaServerRuntime({
    env: {
      LLAMA_SERVER_BIN: "C:\\llama\\llama-server.exe",
      LLAMA_SPEC_NGRAM_TYPE: "ngram-mod",
      LLAMA_SPEC_NGRAM_MIN: "32",
      LLAMA_SPEC_NGRAM_MAX: "64",
      LLAMA_SPEC_NGRAM_MATCH: "16",
    },
    probeHelp: () => [...supported].join(" "),
    registerExitHandlers: false,
  });
  const args = runtime.buildServerArgs("C:\\models\\coder-14b.gguf", 8090, null, "coding", "C:\\llama\\llama-server.exe");
  assert.ok(args.includes("--spec-type"));
  assert.equal(args[args.indexOf("--spec-type") + 1], "ngram-mod");
  assert.equal(args[args.indexOf("--spec-ngram-mod-n-min") + 1], "32");
  assert.equal(args[args.indexOf("--spec-ngram-mod-n-max") + 1], "64");
  assert.equal(args[args.indexOf("--spec-ngram-mod-n-match") + 1], "16");
});

test("#2 Exact-VRAM Budget Quants: enforces RTX 5080 States 1/1b/2/3 and plans quant mix", () => {
  const s1b = computeExactVramBudget({ state: "state1b", reserveHeadroomMb: 1536 });
  assert.ok(s1b.maxAllowedTotalMb <= 15000);
  assert.ok(s1b.maxModelWeightsMb > 5000 && s1b.maxModelWeightsMb < 7500);

  const check9bState1 = validateStateVramBudget({ modelFootprintMb: 5366, state: "state1", reserveHeadroomMb: 1536 });
  assert.equal(check9bState1.withinBudget, true);
  assert.ok(check9bState1.freeMb >= 1024);

  // State 1b (2 GB KV cache) + 5366 MB Q4_K_M exceeds 1536 MB reserve until quantized via Exact-Budget planner
  const check9bState1bTight = validateStateVramBudget({ modelFootprintMb: 5366, state: "state1b", reserveHeadroomMb: 1536 });
  assert.equal(check9bState1bTight.withinBudget, false);
  const check9bState1bFloor = validateStateVramBudget({ modelFootprintMb: 5366, state: "state1b", reserveHeadroomMb: 1024 });
  assert.equal(check9bState1bFloor.withinBudget, true);

  const check14bInState2 = validateStateVramBudget({ modelFootprintMb: 8570, state: "state2", reserveHeadroomMb: 1303 });
  assert.equal(check14bInState2.withinBudget, false);

  const plan = planQuantMixForBudget({
    baseSizeBytes: 8.98 * 1024 ** 3,
    targetBytes: 6.8 * 1024 ** 3,
    baseQuant: "Q4_K_M",
  });
  assert.equal(plan.fitsAsIs, false);
  assert.ok(plan.reclaimedMb >= 1500);
  assert.match(plan.tensorTypeFileContent, /ffn_gate=/);
});

test("#3 RadixAttention / KV Prefix Reuse: --cache-reuse emitted and static prefix hash tracks hits", async () => {
  const runtime = createLlamaServerRuntime({
    env: { LLAMA_CACHE_REUSE: "256", LLAMA_SLOT_PROMPT_SIMILARITY: "0.25" },
    probeHelp: () => "--cache-ram --cache-reuse --slot-prompt-similarity",
    registerExitHandlers: false,
  });
  const args = runtime.buildServerArgs("C:\\models\\qwen9b.gguf", 8090, null, "default", "C:\\llama\\llama-server.exe");
  assert.equal(args[args.indexOf("--cache-reuse") + 1], "256");
  assert.equal(args[args.indexOf("--slot-prompt-similarity") + 1], "0.25");

  resetPromptCompositionReport();
  const h1 = hashStaticPrefix(["sys", "proj", "skills"]);
  const r1 = recordPromptComposition("s-radix", [{ name: "system-prompt", chars: 100 }], { staticPrefixHash: h1 });
  assert.equal(r1.prefixCacheHitExpected, false);
  const r2 = recordPromptComposition("s-radix", [{ name: "system-prompt", chars: 100 }], { staticPrefixHash: h1 });
  assert.equal(r2.prefixCacheHitExpected, true);
  await finalizePromptComposition(r2, { promptUsage: { promptTokens: 1000, promptN: 20, cacheN: 980 } });
  assert.equal(r2.cacheReuseRatio, 0.98);
});

test("#83 ICL as Implicit Mesa-Optimization: canonical rule ordering stays stable across turns", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-w1a-icl-"));
  const approvalGate = createApprovalGate({ dataDir: dir, guardianAuditLog: { append() {} } });
  const lessons = createLessons({ file: path.join(dir, "lessons.json"), approvalGate, env: {} });
  const l1 = lessons.record({ issue: 1, title: "A" }, "failed", "err1");
  const l2 = lessons.record({ issue: 2, title: "B" }, "failed", "err2");
  await lessons.promote(l2.id, "Rule B");
  await approvalGate.decide(approvalGate.listPending()[0].id, "allow-once");
  await lessons.promote(l1.id, "Rule A");
  await approvalGate.decide(approvalGate.listPending()[0].id, "allow-once");

  const prefix1 = lessons.formatMesaPrefix({
    issue: 3,
    exemplars: [{ id: "z", text: "Ex Z" }, { id: "a", text: "Ex A" }],
  });
  const prefix2 = lessons.formatMesaPrefix({
    issue: 3,
    exemplars: [{ id: "a", text: "Ex A" }, { id: "z", text: "Ex Z" }],
  });
  assert.equal(prefix1, prefix2);
  assert.ok(prefix1.indexOf("Ex A") < prefix1.indexOf("Ex Z"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("#84 Non-Semantic Prompt-Steering Guardrails: strips emojis in prose but preserves fenced & inline code", () => {
  const input = "🚀 Let's fix this!\n═══\nUse `const icon = '🔥';` cleanly.\n```js\nconst badge = '✅';\n```\n🎯 Done!";
  const cleaned = sanitizeCodingPrompt(input);
  assert.doesNotMatch(cleaned, /🚀|🎯|═══/);
  assert.match(cleaned, /`const icon = '🔥';`/);
  assert.match(cleaned, /const badge = '✅';/);
  assert.equal(sanitizeCodingContext(input), cleaned);
});
