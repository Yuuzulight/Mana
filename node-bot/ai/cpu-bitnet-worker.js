"use strict";

// Wave 3A #18 (bitnet.cpp 1-bit CPU) & #19 (BitNet b1.58):
// Zero-VRAM CPU background worker for proactive.js, briefing.js, and triage
// while GPU is busy or FFXIV State 3 Gaming Guard is active.

const fs = require("node:fs");
const path = require("node:path");
const { execFile: defaultExecFile } = require("node:child_process");

function detectBitnetRuntime({
  binPath = process.env.MANA_BITNET_BIN || "",
  modelPath = process.env.MANA_BITNET_MODEL || "",
  fsImpl = fs,
} = {}) {
  const candidates = [
    binPath,
    path.resolve(__dirname, "../../tools/llama/bitnet-cli.exe"),
    path.resolve(__dirname, "../../tools/llama/llama-b10507-bin-win-cuda-12.4-x64/llama-cli.exe"),
  ].filter(Boolean);

  const resolvedBin = candidates.find((p) => {
    try { return fsImpl.existsSync(p); } catch { return false; }
  }) || null;

  const hasModel = Boolean(modelPath && (() => {
    try { return fsImpl.existsSync(modelPath); } catch { return false; }
  })());

  return {
    available: Boolean(resolvedBin && hasModel),
    binPath: resolvedBin,
    modelPath: hasModel ? modelPath : null,
    mode: hasModel ? "bitnet-cpu" : "deterministic-fallback",
  };
}

function deterministicHeuristicTriage(prompt) {
  const raw = String(prompt || "").trim();
  const urgent = /\b(urgent|deadline|reminder|error|failed|alert|tonight|today)\b/i.test(raw);
  const compact = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "))
    .slice(0, 3)
    .map((l) => l.slice(2))
    .join("; ");
  return {
    text: compact || raw.slice(0, 200),
    urgent,
    source: "cpu-heuristic",
    vramMb: 0,
  };
}

function createCpuBitnetWorker({
  binPath = process.env.MANA_BITNET_BIN || "",
  modelPath = process.env.MANA_BITNET_MODEL || "",
  threads = 4,
  ramBudgetMb = 1200,
  execFile = defaultExecFile,
  fsImpl = fs,
} = {}) {
  function getRuntimeInfo() {
    return detectBitnetRuntime({ binPath, modelPath, fsImpl });
  }

  function isAvailable() {
    return getRuntimeInfo().available;
  }

  function estimateResources() {
    // Hard invariant: CPU BitNet worker NEVER allocates GPU VRAM.
    return { vramMb: 0, ramMb: ramBudgetMb, device: "cpu", threads };
  }

  async function triageText(prompt, { maxTokens = 96, timeoutMs = 8000 } = {}) {
    const info = getRuntimeInfo();
    if (!info.available) {
      return deterministicHeuristicTriage(prompt);
    }
    return new Promise((resolve) => {
      const args = [
        "-m", info.modelPath,
        "-ngl", "0",
        "-t", String(threads),
        "-n", String(maxTokens),
        "-p", String(prompt || ""),
        "--no-display-prompt",
      ];
      execFile(info.binPath, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
        if (err || !String(stdout || "").trim()) {
          return resolve(deterministicHeuristicTriage(prompt));
        }
        return resolve({
          text: String(stdout).trim().slice(0, 360),
          urgent: /\b(urgent|deadline|alert|error|failed)\b/i.test(String(stdout)),
          source: "bitnet-cpu-cli",
          vramMb: 0,
        });
      });
    });
  }

  return {
    isAvailable,
    estimateResources,
    triageText,
    getRuntimeInfo,
  };
}

module.exports = {
  detectBitnetRuntime,
  deterministicHeuristicTriage,
  createCpuBitnetWorker,
};
