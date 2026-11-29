"use strict";

const { execFileSync } = require("node:child_process");
const {
  RTX_5080_TOTAL_MB,
  STATE_BUDGET_PRESETS,
  computeExactVramBudget,
} = require("../../../node-bot/utils/exact-vram-quant-profiler");

const HARDWARE_LIMITS = Object.freeze({
  TOTAL_MIB: RTX_5080_TOTAL_MB,
  MAX_USED_MIB: 15360,
  MIN_FREE_MIB: 1024,
  STATE1_MAX_GB: 14.5,
  STATE1B_MAX_GB: 15.0,
  STATE2_MAX_GB: 15.0,
  STATE3_MAX_GB: 6.0,
});

const WATCHED_GAMES = Object.freeze([
  "ffxiv_dx11",
  "ffxiv_dx11.exe",
  "ffxiv",
  "League of Legends.exe",
  "LeagueClientUx.exe",
]);

function defaultExec(cmd, args) {
  return execFileSync(cmd, args, { encoding: "utf8", timeout: 5000, windowsHide: true });
}

function isGamingActive(execFn = defaultExec) {
  try {
    const out = String(execFn("tasklist", ["/NH"]) || "");
    if (/ffxiv_dx11\.exe|League of Legends\.exe|LeagueClientUx\.exe/i.test(out)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function sampleGpuMemory(execFn = defaultExec) {
  try {
    const raw = String(
      execFn("nvidia-smi", [
        "--query-gpu=memory.used,memory.free,memory.total",
        "--format=csv,noheader,nounits",
      ]) || "",
    ).trim();
    const first = raw.split(/\r?\n/)[0] || "";
    const parts = first.split(",").map((s) => Number(s.trim()));
    if (parts.length >= 3 && parts.every(Number.isFinite)) {
      return { usedMiB: parts[0], freeMiB: parts[1], totalMiB: parts[2], available: true };
    }
  } catch {
    // Fallback when nvidia-smi is unavailable in CI.
  }
  return { usedMiB: null, freeMiB: null, totalMiB: HARDWARE_LIMITS.TOTAL_MIB, available: false };
}

function evaluateVramBudget(candidate, state = candidate?.state || "state1", overheadOverrides = {}) {
  const weightsGb = Number(candidate?.weightsGb ?? candidate?.vramGb ?? 0);
  const weightsMb = Math.round(weightsGb * 1024);
  const preset = STATE_BUDGET_PRESETS[state] || STATE_BUDGET_PRESETS.state1;
  const kvCacheMb = candidate?.kvMbEstimate16k ?? preset.kvCacheMb;
  const budget = computeExactVramBudget({
    state,
    kvCacheMb,
    ...overheadOverrides,
  });

  const projectedWeightsMb = Math.ceil(weightsMb * 1.05);
  const projectedTotalMb = budget.nonWeightMb + projectedWeightsMb;
  const maxAllowedMb = Math.round(
    (state === "state1" ? HARDWARE_LIMITS.STATE1_MAX_GB : state === "state3" ? HARDWARE_LIMITS.STATE3_MAX_GB : HARDWARE_LIMITS.STATE2_MAX_GB) * 1024,
  );
  const effectiveMaxMb = state === "state3" ? preset.maxManaStackMb : maxAllowedMb;
  const compareMb =
    state === "state3"
      ? budget.breakdown.ttsMb + budget.breakdown.sttMb + budget.breakdown.embedderMb + budget.breakdown.mmprojMb + budget.breakdown.kvCacheMb + projectedWeightsMb
      : projectedTotalMb;
  const ok = compareMb <= effectiveMaxMb && projectedWeightsMb <= budget.maxModelWeightsMb;

  return {
    ok,
    state,
    weightsMb,
    projectedTotalGb: Number((compareMb / 1024).toFixed(2)),
    limitGb: Number((effectiveMaxMb / 1024).toFixed(2)),
    maxModelWeightsGb: Number((budget.maxModelWeightsMb / 1024).toFixed(2)),
    freeHeadroomGb: Number(((HARDWARE_LIMITS.TOTAL_MIB - projectedTotalMb) / 1024).toFixed(2)),
    reason: ok
      ? "fits_rtx5080_budget"
      : compareMb > effectiveMaxMb
        ? `exceeds_${state}_cap (${(compareMb / 1024).toFixed(2)}GB > ${(effectiveMaxMb / 1024).toFixed(2)}GB)`
        : `exceeds_${state}_headroom_cap (projWeights ${(projectedWeightsMb / 1024).toFixed(2)}GB > max ${(budget.maxModelWeightsMb / 1024).toFixed(2)}GB)`,
  };
}

module.exports = {
  HARDWARE_LIMITS,
  WATCHED_GAMES,
  isGamingActive,
  sampleGpuMemory,
  evaluateVramBudget,
};
