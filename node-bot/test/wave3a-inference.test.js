"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  estimateKvCacheMb,
  buildDuoAttentionPolicy,
  selectKvCacheConfigForBudget,
} = require("../utils/kv-sparsity-policy");
const {
  createServerConfig,
  selectSpeculativeStrategy,
} = require("../ai/llama/server-config");
const {
  createCpuBitnetWorker,
  deterministicHeuristicTriage,
} = require("../ai/cpu-bitnet-worker");
const {
  BYTE_MODEL_PROFILE,
  encodeUtf8ByteChunks,
  evaluateState3GamingFit,
} = require("../utils/byte-model-profile");
const { createBriefing } = require("../briefing");
const { triageCandidateWithCpuWorker } = require("../proactive");

test("#12 Quest & #13 DuoAttention squeeze 131k KV cache cleanly <= 2048 MB", () => {
  const f16Mb = estimateKvCacheMb({ ctxSize: 131072, kType: "f16", vType: "f16", sparsityRatio: 1 });
  assert.ok(f16Mb > 16000, `Expected f16 131k KV > 16 GB, got ${f16Mb} MB`);

  const duo = buildDuoAttentionPolicy({ ctxSize: 131072 });
  assert.ok(duo.effectiveSparsityRatio < 0.06);

  const selected = selectKvCacheConfigForBudget({ ctxSize: 131072, maxKvMb: 2048 });
  assert.equal(selected.fits, true);
  assert.ok(selected.kvMb <= 2048, `Expected selected KV <= 2048 MB, got ${selected.kvMb} MB`);
});

test("#14 Medusa/Lookahead & #15 EAGLE-2 speculative flags emit cleanly when supported", () => {
  const eagle = selectSpeculativeStrategy({
    role: "coding",
    draftModelPath: "D:/models/draft.gguf",
    hasEagleHead: true,
    freeVramMb: 3500,
    supportsFlag: (_, flag) => flag === "--model-draft" || flag === "--spec-type",
  });
  assert.equal(eagle.strategy, "eagle2");
  assert.equal(eagle.specType, "draft-eagle3");

  const medusa = selectSpeculativeStrategy({
    role: "coding",
    supportsFlag: (_, flag) => flag === "--spec-type" || flag === "--draft-max",
  });
  assert.equal(medusa.strategy, "medusa_lookahead");

  const cfg = createServerConfig({
    env: {
      LLAMA_KV_CACHE_TYPE_K: "q4_0",
      LLAMA_KV_CACHE_TYPE_V: "q4_0",
      LLAMA_SWA_FULL: "1",
      LLAMA_SPEC_EAGLE: "1",
      LLAMA_SPEC_DRAFT_MODEL: "D:/models/eagle.gguf",
      LLAMA_SPEC_DRAFT_MAX: "6",
    },
    fs,
    threads: 4,
    state: { gamingModel: false },
    supportsFlag: () => true,
    supportsLoadMode: () => false,
    isLocalModelSpec: () => false,
    vramGuardEnabled: false,
    detectGpuVramUsage: () => null,
    findMmproj: () => null,
    configuredContext: () => 16384,
    findLoraAdapters: () => null,
    PROFILE_TUNING: {},
  });
  const args = cfg.buildServerArgs("resident.gguf", 8080, null, "quality", "llama-server.exe");
  assert.ok(args.includes("--cache-type-k") && args.includes("q4_0"));
  assert.ok(args.includes("--swa-full"));
  assert.ok(args.includes("--model-draft") && args.includes("--draft-max"));
  assert.ok(args.includes("draft-eagle3"));
});

test("#18 bitnet.cpp & #19 BitNet b1.58 CPU worker never allocates GPU VRAM and supports briefing/proactive", async () => {
  const worker = createCpuBitnetWorker({ binPath: "", modelPath: "" });
  assert.equal(worker.estimateResources().vramMb, 0);
  assert.equal(worker.estimateResources().device, "cpu");

  const h = deterministicHeuristicTriage("Reminders today:\n- 09:00 Urgent deploy\n- Buy tea");
  assert.equal(h.vramMb, 0);
  assert.equal(h.urgent, true);

  const proRes = await triageCandidateWithCpuWorker("- Deadline today", worker);
  assert.equal(proRes.vramMb, 0);
  assert.equal(proRes.urgent, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-briefing-test-"));
  const tmpFile = path.join(tmpDir, "briefing.json");
  const offered = [];
  const fixedNow = new Date(2026, 10, 29, 9, 0, 0).getTime();
  try {
    const briefing = createBriefing({
      filePath: tmpFile,
      listFacts: () => [],
      listJobs: () => [{ jobType: "reminder", enabled: true, nextRunAt: fixedNow + 60000, name: "Stretch break" }],
      searchWeb: async () => [],
      runLocalReply: async () => null,
      offer: (cand) => offered.push(cand),
      cpuWorker: worker,
      now: () => fixedNow,
    });
    await briefing.maybeRun();
    assert.equal(offered.length, 1);
    assert.match(offered[0].payload.text, /Stretch break/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("#21 Breaking the Token Ceiling 1B byte-model fits State 3 gaming ceiling <= 6.0 GB", () => {
  const fit = evaluateState3GamingFit({ activeStackGb: 3.9, candidateGb: BYTE_MODEL_PROFILE.weightsGb });
  assert.equal(fit.ok, true);
  assert.equal(fit.totalManaGb, 4.7);
  assert.ok(fit.savingsVsBaselineGb >= 1.5);

  // UTF-8 boundary check: 4-byte emoji + ASCII split across chunks without corrupting bytes
  const chunks = encodeUtf8ByteChunks("hello 👋 world 🌸 mana", 8);
  const decoded = Buffer.concat(chunks).toString("utf8");
  assert.equal(decoded, "hello 👋 world 🌸 mana");
  assert.ok(chunks.every((c) => c.length <= 8));
});
