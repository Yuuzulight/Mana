"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { evaluateVramBudget, isGamingActive, sampleGpuMemory } = require("./vram-guard");

function findLocalGguf(candidate, modelsDir) {
  if (!modelsDir || !fs.existsSync(modelsDir)) return null;
  const pattern = candidate?.ggufPattern ? new RegExp(candidate.ggufPattern, "i") : null;
  if (!pattern) return null;
  const entries = fs.readdirSync(modelsDir).filter((n) => n.endsWith(".gguf"));
  const hit = entries.find((n) => pattern.test(n));
  return hit ? path.join(modelsDir, hit) : null;
}

function evaluateLlmCandidate(candidate, opts = {}) {
  const modelsDir = opts.modelsDir || path.resolve(__dirname, "../../llama/gguf-models");
  const gamingActive = opts.gamingActive ?? isGamingActive(opts.execFn);
  const dryRun = opts.dryRun !== undefined ? Boolean(opts.dryRun) : true;
  const localGguf = findLocalGguf(candidate, modelsDir);
  const vram = evaluateVramBudget(candidate, candidate.state || "state1");

  let status = "DEFERRED";
  let reason = "";
  let promoted = false;

  if (!vram.ok) {
    status = "REJECTED";
    reason = `VRAM budget failure: ${vram.reason}`;
  } else if (gamingActive && !dryRun) {
    status = "DEFERRED";
    reason = "Blocked by State 3 Gaming Guard (ffxiv_dx11.exe active)";
  } else if (!localGguf) {
    status = dryRun ? "BENCHMARKED" : "DEFERRED";
    reason = gamingActive
      ? "Dry-run VRAM/architecture profiled; live GPU run deferred (ffxiv_dx11 active & weights not downloaded)"
      : "Dry-run VRAM/architecture profiled; local GGUF not downloaded";
  } else if (gamingActive || dryRun) {
    status = "BENCHMARKED";
    reason = gamingActive
      ? "Dry-run VRAM profiled with Gaming Guard active"
      : "Dry-run VRAM profiled (pass --live to execute llama-server)";
  }

  return {
    id: candidate.id,
    name: candidate.name,
    track: candidate.track,
    state: candidate.state,
    localGguf: localGguf ? path.basename(localGguf) : null,
    vram,
    gamingBlocked: gamingActive,
    status,
    promoted,
    reason,
    priorMeasuredNotes: candidate.priorMeasuredNotes || null,
  };
}

function runLlmShootout(manifest, opts = {}) {
  const gamingActive = opts.gamingActive ?? isGamingActive(opts.execFn);
  const gpu = opts.gpu || sampleGpuMemory(opts.execFn);
  const llmCandidates = (manifest.candidates || []).filter(
    (c) => c.track === "resident_brain" || c.track === "coder_ondemand",
  );
  const results = llmCandidates.map((c) => evaluateLlmCandidate(c, { ...opts, gamingActive }));
  return {
    track: "llm",
    gamingActive,
    gpu,
    baselines: {
      resident_brain: manifest.baselines?.resident_brain,
      coder_ondemand: manifest.baselines?.coder_ondemand,
    },
    results,
  };
}

module.exports = {
  findLocalGguf,
  evaluateLlmCandidate,
  runLlmShootout,
};
