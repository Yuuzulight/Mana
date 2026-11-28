"use strict";

// Wave 1A #2: llama.cpp Exact-VRAM Budget Quants profiler & planner.
// Computes RTX 5080 (16 GB) state budgets (States 1, 1b, 2, 3) and generates
// per-tensor --tensor-type-file recipes + llama-quantize --dry-run size checks
// so State 1b and State 2 always preserve >= 1.0–1.5 GB free VRAM headroom.

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { BYTE_MODEL_PROFILE, evaluateState3GamingFit } = require("./byte-model-profile");

const RTX_5080_TOTAL_MB = 16303;
const DEFAULT_HARD_CEILING_MB = 15000;
const STATE_BUDGETS = Object.freeze({
  state1MaxGb: 14.5,
  state1bMaxGb: 15.0,
  state2MaxGb: 15.0,
  state3MaxGb: 6.0,
});

const STATE_BUDGET_PRESETS = Object.freeze({
  state1: {
    label: "Everyday Resident (16k ctx)",
    maxTotalMb: 14500,
    minHeadroomMb: 1536,
    ttsMb: 3072,
    sttMb: 1024,
    embedderMb: 655,
    desktopLive2dMb: 1843,
    mmprojMb: 635,
    kvCacheMb: 1229,
  },
  state1b: {
    label: "Deep Context (131k ctx)",
    maxTotalMb: 15000,
    minHeadroomMb: 1303,
    ttsMb: 3072,
    sttMb: 1024,
    embedderMb: 655,
    desktopLive2dMb: 1843,
    mmprojMb: 635,
    kvCacheMb: 2048,
  },
  state2: {
    label: "On-Demand Coding Workshop",
    maxTotalMb: 15000,
    minHeadroomMb: 1303,
    ttsMb: 3072,
    sttMb: 1024,
    embedderMb: 655,
    desktopLive2dMb: 1843,
    mmprojMb: 0,
    kvCacheMb: 1229,
  },
  state3: {
    label: "Gaming Active (FFXIV)",
    maxTotalMb: 15000,
    maxManaStackMb: 6144,
    minHeadroomMb: 1303,
    ttsMb: 2765,
    sttMb: 1024,
    embedderMb: 0,
    desktopLive2dMb: 6656,
    mmprojMb: 0,
    kvCacheMb: 307,
  },
});

function computeExactVramBudget({
  totalVramMb = RTX_5080_TOTAL_MB,
  state = "state1b",
  reserveHeadroomMb,
  ttsMb,
  sttMb,
  embedderMb,
  desktopLive2dMb,
  mmprojMb,
  kvCacheMb,
  overheadFactor = 1.05,
} = {}) {
  const preset = STATE_BUDGET_PRESETS[state] || STATE_BUDGET_PRESETS.state1b;
  const fixedResident = {
    ttsMb: ttsMb ?? preset.ttsMb,
    sttMb: sttMb ?? preset.sttMb,
    embedderMb: embedderMb ?? preset.embedderMb,
    desktopLive2dMb: desktopLive2dMb ?? preset.desktopLive2dMb,
    mmprojMb: mmprojMb ?? preset.mmprojMb,
    kvCacheMb: kvCacheMb ?? preset.kvCacheMb,
  };
  const headroomMb = reserveHeadroomMb ?? preset.minHeadroomMb;
  const maxAllowedTotalMb = Math.min(preset.maxTotalMb || DEFAULT_HARD_CEILING_MB, totalVramMb - headroomMb);
  const nonWeightMb = Object.values(fixedResident).reduce((a, b) => a + b, 0);
  let maxModelWeightsMb = Math.max(0, Math.floor((maxAllowedTotalMb - nonWeightMb) / overheadFactor));
  if (preset.maxManaStackMb) {
    const manaNonWeight = fixedResident.ttsMb + fixedResident.sttMb + fixedResident.embedderMb + fixedResident.mmprojMb + fixedResident.kvCacheMb;
    const stackCapWeights = Math.max(0, Math.floor((preset.maxManaStackMb - manaNonWeight) / overheadFactor));
    maxModelWeightsMb = Math.min(maxModelWeightsMb, stackCapWeights);
  }
  return {
    state,
    label: preset.label,
    totalVramMb,
    reserveHeadroomMb: headroomMb,
    maxAllowedTotalMb,
    nonWeightMb,
    maxModelWeightsMb,
    maxModelWeightsBytes: maxModelWeightsMb * 1024 * 1024,
    breakdown: fixedResident,
  };
}

// Generates a llama-quantize --tensor-type-file recipe targeting an exact byte budget
// by stepping down non-sensitive FFN tensors while keeping attention/output tensors crisp.
function planQuantMixForBudget({
  baseSizeBytes,
  targetBytes,
  baseQuant = "Q4_K_M",
  modelFamily = "qwen",
} = {}) {
  if (!Number.isFinite(baseSizeBytes) || baseSizeBytes <= 0) {
    throw new Error("baseSizeBytes must be a positive number");
  }
  if (!Number.isFinite(targetBytes) || targetBytes <= 0) {
    throw new Error("targetBytes must be a positive number");
  }

  const ratio = targetBytes / baseSizeBytes;
  if (ratio >= 1.0) {
    return {
      fitsAsIs: true,
      baseQuant,
      recommendedQuant: baseQuant,
      estimatedBytes: baseSizeBytes,
      reclaimedBytes: 0,
      tensorTypeRules: [],
      tensorTypeFileContent: "# Model already fits target byte budget\n",
    };
  }

  const tiers = [
    { name: "Q4_K_S", factor: 0.93, rules: ["ffn_gate=q4_k", "ffn_up=q4_k", "ffn_down=iq4_nl"] },
    { name: "IQ4_XS", factor: 0.88, rules: ["ffn_gate=iq4_xs", "ffn_up=iq4_xs", "ffn_down=iq4_xs", "attn_q=q4_k", "attn_v=q5_0"] },
    { name: "Q3_K_M", factor: 0.81, rules: ["ffn_gate=q3_k", "ffn_up=q3_k", "ffn_down=q4_k", "attn_v=q4_k", "output.weight=q6_k"] },
    { name: "Q3_K_S", factor: 0.74, rules: ["ffn_gate=q3_k", "ffn_up=q3_k", "ffn_down=q3_k", "attn_k=q3_k", "attn_v=q4_k"] },
    { name: "IQ3_XS", factor: 0.69, rules: ["ffn_gate=iq3_xs", "ffn_up=iq3_xs", "ffn_down=iq3_xs", "attn_v=q4_k", "token_embd.weight=q4_k"] },
    { name: "IQ2_M", factor: 0.57, rules: ["ffn_gate=iq2_m", "ffn_up=iq2_m", "ffn_down=iq2_m", "attn_q=iq3_xs", "attn_v=q4_k"] },
  ];

  const chosen = tiers.find((t) => ratio >= t.factor) || tiers[tiers.length - 1];
  const estimatedBytes = Math.round(baseSizeBytes * chosen.factor);
  const reclaimedBytes = Math.max(0, baseSizeBytes - estimatedBytes);
  const header = [
    `# Exact-VRAM Budget Quant Recipe (${modelFamily}, target ${(targetBytes / (1024 ** 3)).toFixed(2)} GiB)`,
    `# Base: ${baseQuant} (${(baseSizeBytes / (1024 ** 3)).toFixed(2)} GiB) -> ${chosen.name} (~${(estimatedBytes / (1024 ** 3)).toFixed(2)} GiB)`,
    ...chosen.rules,
  ].join("\n");

  return {
    fitsAsIs: false,
    baseQuant,
    recommendedQuant: chosen.name,
    estimatedBytes,
    reclaimedBytes,
    reclaimedMb: Math.round(reclaimedBytes / (1024 * 1024)),
    tensorTypeRules: chosen.rules,
    tensorTypeFileContent: `${header}\n`,
  };
}

function dryRunQuantize({ quantizeBin, modelPath, targetQuant = "IQ4_XS", tensorTypeFile = null, exec = null } = {}) {
  if (!quantizeBin || !fs.existsSync(quantizeBin)) {
    return { ok: false, error: "llama-quantize binary not found" };
  }
  if (!modelPath || !fs.existsSync(modelPath)) {
    return { ok: false, error: "modelPath not found" };
  }
  const args = ["--dry-run", "--allow-requantize"];
  if (tensorTypeFile) {
    args.push("--tensor-type-file", tensorTypeFile);
  }
  args.push(modelPath, targetQuant);
  try {
    let combined = "";
    if (typeof exec === "function") {
      combined = String(exec(quantizeBin, args, { encoding: "utf8", timeout: 30000, windowsHide: true, cwd: path.dirname(quantizeBin) }) || "");
    } else {
      const res = spawnSync(quantizeBin, args, {
        encoding: "utf8",
        timeout: 30000,
        windowsHide: true,
        cwd: path.dirname(quantizeBin),
      });
      if (res.status !== 0) {
        return { ok: false, error: (res.stderr || res.stdout || `exit ${res.status}`).trim() };
      }
      combined = `${res.stdout || ""}\n${res.stderr || ""}`;
    }
    const sizeMatch = combined.match(/quant size\s*=\s*([\d.]+)\s*(MiB|GiB)/i)
      || combined.match(/model size\s*=\s*([\d.]+)\s*(MiB|GiB)/i)
      || combined.match(/([\d.]+)\s*(MiB|GiB)/i);
    let dryRunMb = null;
    if (sizeMatch) {
      const val = Number(sizeMatch[1]);
      dryRunMb = /gib/i.test(sizeMatch[2]) ? Math.round(val * 1024) : Math.round(val);
    }
    return { ok: true, dryRunMb, stdout: combined.trim() };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
}

function evaluateByteModelState3(opts = {}) {
  return evaluateState3GamingFit(opts);
}

module.exports = {
  RTX_5080_TOTAL_MB,
  DEFAULT_HARD_CEILING_MB,
  STATE_BUDGETS,
  STATE_BUDGET_PRESETS,
  BYTE_MODEL_PROFILE,
  computeExactVramBudget,
  planQuantMixForBudget,
  dryRunQuantize,
  evaluateByteModelState3,
};
