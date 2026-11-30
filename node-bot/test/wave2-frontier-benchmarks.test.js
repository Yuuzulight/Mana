"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { evaluateVramBudget, isGamingActive } = require("../../tools/benchmarks/frontier-2026/vram-guard");
const { evaluateVoiceCandidate } = require("../../tools/benchmarks/frontier-2026/voice-shootout");
const { scoreGroundingPredictions } = require("../../tools/benchmarks/frontier-2026/gui-grounding-shootout");
const { runAll } = require("../../tools/benchmarks/frontier-2026/run-all");

test("Wave 2 candidates.json covers all 16 frontier benchmark items", () => {
  const manifestPath = path.resolve(__dirname, "../../tools/benchmarks/frontier-2026/candidates.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const ids = manifest.candidates.map((c) => c.id).sort((a, b) => a - b);
  assert.deepEqual(ids, [4, 5, 6, 7, 8, 9, 10, 11, 16, 17, 22, 67, 68, 69, 70, 78]);
});

test("vram-guard blocks Gaming Guard (ffxiv_dx11) and rejects over-budget models", () => {
  const active = isGamingActive(() => "ffxiv_dx11.exe               30852 Console");
  assert.equal(active, true);
  const inactive = isGamingActive(() => "INFO: No tasks are running");
  assert.equal(inactive, false);

  // Kintsugi 27B (12 GB) cannot fit alongside resident State 1 / State 2 services (12*1.05 + 7.82 > 15 GB)
  const kintsugi = evaluateVramBudget({ name: "Kintsugi 27B", weightsGb: 12.0, kvMbEstimate16k: 2048 }, "state2");
  assert.equal(kintsugi.ok, false);
  assert.match(kintsugi.reason, /exceeds_state2_cap/);

  // Ternary Bonsai 2.5 27B (5.9 GB) fits State 2 budget cleanly
  const bonsai = evaluateVramBudget({ name: "Ternary Bonsai 2.5 27B", weightsGb: 5.9, kvMbEstimate16k: 1229 }, "state2");
  assert.equal(bonsai.ok, true);
});

test("voice-shootout enforces Active Voice Stack Lock and strict WER/CER/TTFA/VRAM gates", () => {
  const locked = evaluateVoiceCandidate({ id: 99, name: "Fish Speech S1-mini" });
  assert.equal(locked.status, "REJECTED");
  assert.equal(locked.reason, "permanently_dropped_voice_lock");

  const failWer = evaluateVoiceCandidate(
    { id: 67, name: "CosyVoice 2", vramGb: 2.8 },
    { wer: 0.052, cer: 0.02, ttfaMs: 240, speakerSim: 0.91, vramGb: 2.8 },
  );
  assert.equal(failWer.status, "REJECTED");
  assert.match(failWer.reason, /WER 5\.20% > 4\.5%/);

  const passAll = evaluateVoiceCandidate(
    { id: 70, name: "AivisSpeech", vramGb: 1.6 },
    { wer: 0.031, cer: 0.019, ttfaMs: 190, speakerSim: 0.93, vramGb: 1.6 },
  );
  assert.equal(passAll.status, "ADOPTED");
  assert.equal(passAll.promoted, true);
});

test("gui-grounding-shootout scores center-in-bbox accuracy and runAll --dry-run evaluates all 16 items", () => {
  const score = scoreGroundingPredictions([
    { bbox: [0, 0, 100, 100], pred: [50, 50], latencyMs: 30 },
    { bbox: [0, 0, 100, 100], pred: [150, 50], latencyMs: 50 },
  ]);
  assert.equal(score.accuracyPct, 50);
  assert.equal(score.meanLatencyMs, 40);

  const report = runAll({
    dryRun: true,
    writeReport: false,
    execFn: (cmd) => (cmd === "tasklist" ? "ffxiv_dx11.exe 30852" : "5042, 10938, 16303"),
  });
  assert.equal(report.totalCandidates, 16);
  assert.equal(report.gamingActive, true);
  assert.ok(report.results.every((r) => ["BENCHMARKED", "REJECTED", "DEFERRED", "ADOPTED"].includes(r.status)));
});
