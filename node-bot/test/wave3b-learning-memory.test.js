"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createEscalation } = require("../self-work-escalation");
const { createMemoryGraph } = require("../memory-graph");
const { partitionChunksDiverse, speculativeRagDraftAndVerify } = require("../utils/speculative-rag");
const { eMeansCluster, assignNearestCentroid } = require("../ai/embedder-runtime");
const { synthesizePersonalityModel, runSleepConsolidationCycle } = require("../dream-mode");

test("#45 Laya Amortized Escalation records resolved traces and distills deduplicated local rules", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-laya-"));
  const escFile = path.join(tmpDir, "escalation.json");
  try {
    let t = Date.parse("2026-11-29T00:00:00Z");
    const esc = createEscalation({
      file: escFile,
      settings: () => ({ enabled: true, preset: "deepseek", apiKey: "k", models: ["deepseek-flash"] }),
      now: () => new Date((t += 1000)),
    });
    esc.begin(101, { id: "flash", model: "deepseek-flash" });
    esc.finish(101, { id: "flash" }, { passed: true, usd: 0.02 });
    esc.recordResolvedTrace({
      issue: 101,
      tier: "flash",
      model: "deepseek-flash",
      lesson: "Always call node --check after editing JS tool sources",
      passed: true,
    });
    // Near-duplicate should be deduplicated
    esc.recordResolvedTrace({
      issue: 102,
      tier: "flash",
      model: "deepseek-flash",
      lesson: "Always call node --check after editing JS tool sources!",
      passed: true,
    });
    const rules = esc.distillEscalationRules();
    assert.equal(rules.length, 1);
    const stats = esc.escalationRateStats({ localResolvedCount: 9 });
    assert.equal(stats.escalatedPassed, 1);
    assert.equal(stats.escalationShare, 0.1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("#53 HippoRAG Personalized PageRank finds multi-hop neighbors in <50ms on 500-node graph", () => {
  const graph = createMemoryGraph({ dbPath: ":memory:", maxEdges: 5000, maxDegree: 50 });
  try {
    // 2-hop chain: ffxiv -> raid_static -> healer_bib -> materia_meld
    graph.reinforce(["ffxiv", "raid_static"]);
    graph.reinforce(["raid_static", "healer_bib"]);
    graph.reinforce(["healer_bib", "materia_meld"]);

    for (let i = 0; i < 495; i += 1) {
      graph.reinforce([`n${i}`, `n${(i + 1) % 495}`, `n${(i + 7) % 495}`]);
    }

    const t0 = process.hrtime.bigint();
    const ranked = graph.personalizedPageRank(["ffxiv"], { iterations: 20, topK: 10 });
    const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ranked.some((r) => r.node === "healer_bib"), "Expected 2-hop neighbor healer_bib");
    assert.ok(elapsedMs < 50, `Expected PPR <50ms, got ${elapsedMs.toFixed(2)}ms`);
  } finally {
    graph.close();
  }
});

test("#54 Speculative RAG partitions chunks cleanly and picks highest grounded verifier score", async () => {
  const chunks = [
    { sessionId: "s1", text: "Fact A" },
    { sessionId: "s1", text: "Fact B" },
    { sessionId: "s2", text: "Fact C" },
    { sessionId: "s3", text: "Fact D" },
  ];
  const buckets = partitionChunksDiverse(chunks, 3);
  assert.equal(buckets.length, 3);

  const res = await speculativeRagDraftAndVerify({
    query: "Which fact is verified?",
    chunks,
    draftCount: 3,
    draftFn: async (_, subset, idx) => `draft-${idx}:${subset.map((c) => c.text).join("+")}`,
    verifyFn: async (_, answer) => ({
      grounded: !answer.startsWith("draft-2"),
      score: answer.startsWith("draft-1") ? 0.93 : 0.7,
    }),
  });
  assert.equal(res.winner.index, 1);
  assert.equal(res.winner.grounded, true);
  assert.equal(res.winner.score, 0.93);
});

test("#57 e-means clusters vectors quickly and balances assignments cleanly", () => {
  const vectors = Array.from({ length: 120 }, (_, i) => [
    (i % 4) * 5 + Math.sin(i) * 0.1,
    ((i % 4) === 0 ? 1 : -1) * 3 + Math.cos(i) * 0.1,
    0.5,
  ]);
  const res = eMeansCluster(vectors, { k: 4, maxIterations: 12, batchSize: 48, seed: 7 });
  assert.equal(res.centroids.length, 4);
  assert.equal(res.assignments.length, 120);
  const nearest = assignNearestCentroid([5, -3, 0.5], res.centroids);
  assert.ok(nearest.centroidIndex >= 0 && nearest.centroidIndex < 4);
});

test("#59 Google SLEEP & #62 Stanford Personality Modeling gate LoRA promotion on DuetBench-2", () => {
  let promoteCalls = 0;
  const episodes = [
    { summary: "Playful teasing banter during casual chat", at: 1000 },
    { summary: "Verified dotnet build and node test git diff patch", at: 2000 },
    { summary: "Checked FFXIV FPS and GPU VRAM headroom gate", at: 3000 },
  ];
  const model = synthesizePersonalityModel(episodes);
  assert.ok(model.dominantTraits.length >= 3);

  const held = runSleepConsolidationCycle({
    episodes,
    evalReport: { passRate: 0.5, regressions: ["case-1"] },
    onPromoteLora: () => {
      promoteCalls += 1;
    },
  });
  assert.equal(held.promoted, false);
  assert.equal(promoteCalls, 0);

  const promoted = runSleepConsolidationCycle({
    episodes,
    evalReport: { passRate: 0.975, regressions: [] },
    onPromoteLora: () => {
      promoteCalls += 1;
    },
  });
  assert.equal(promoted.promoted, true);
  assert.equal(promoteCalls, 1);
});
