"use strict";

// Wave 1A Benchmark & Verification Harness (CPU-safe when State 3 gaming guard is active)
const path = require("node:path");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");

const {
  computeExactVramBudget,
  planQuantMixForBudget,
  dryRunQuantize,
} = require("../../node-bot/utils/exact-vram-quant-profiler");
const { sanitizeCodingPrompt } = require("../../node-bot/utils/prompt-hygiene");
const { hashStaticPrefix } = require("../../node-bot/prompt-composition-report");

const worktreeRoot = path.resolve(__dirname, "..", "..");
const mainRoot = fs.existsSync(path.join(worktreeRoot, "tools", "llama", "gguf-models"))
  ? worktreeRoot
  : path.resolve(worktreeRoot, "..", "..");
const quantizeBin = path.join(mainRoot, "tools", "llama", "llama-b10507-bin-win-cuda-12.4-x64", "llama-quantize.exe");
const coderModel = path.join(mainRoot, "tools", "llama", "gguf-models", "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf");
const residentModel = path.join(mainRoot, "tools", "llama", "gguf-models", "Qwen3.5-9B-heretic-v2-Q4_K_M.gguf");

console.log("=== WAVE 1A BENCHMARK REPORT ===");

// 1. Exact-VRAM Budget Quants (#2)
for (const state of ["state1", "state1b", "state2", "state3"]) {
  const b = computeExactVramBudget({ state });
  console.log(`[#2 ${state}] maxTotal=${b.maxAllowedTotalMb}MB nonWeight=${b.nonWeightMb}MB maxWeights=${b.maxModelWeightsMb}MB`);
}

if (fs.existsSync(coderModel)) {
  const sizeBytes = fs.statSync(coderModel).size;
  const s2 = computeExactVramBudget({ state: "state2" });
  const plan = planQuantMixForBudget({ baseSizeBytes: sizeBytes, targetBytes: s2.maxModelWeightsBytes, baseQuant: "Q4_K_M" });
  console.log(`[#2 Coder14B Plan] current=${(sizeBytes / (1024 ** 3)).toFixed(2)}GiB recommended=${plan.recommendedQuant} est=${(plan.estimatedBytes / (1024 ** 3)).toFixed(2)}GiB reclaimed=${plan.reclaimedMb}MB`);
  const dry = dryRunQuantize({ quantizeBin, modelPath: coderModel, targetQuant: "IQ4_XS" });
  console.log(`[#2 llama-quantize --dry-run IQ4_XS] ok=${dry.ok} dryRunMb=${dry.dryRunMb}`);
}

if (fs.existsSync(residentModel)) {
  const sizeBytes = fs.statSync(residentModel).size;
  const dry = dryRunQuantize({ quantizeBin, modelPath: residentModel, targetQuant: "IQ4_XS" });
  console.log(`[#2 Resident9B --dry-run IQ4_XS] current=${Math.round(sizeBytes / (1024 * 1024))}MB dryRunMb=${dry.dryRunMb}`);
}

// 2. Prefix Hash Stability (#3)
const t0 = performance.now();
for (let i = 0; i < 1000; i++) hashStaticPrefix(["system", "project", "skills"]);
const hashUs = ((performance.now() - t0) * 1000) / 1000;
console.log(`[#3 Static Prefix Hash Latency] ${hashUs.toFixed(2)} us/call`);

// 3. Prompt Hygiene (#84)
const noisy = "🚀🔥✨ Build Task ═══\nFix `const ok = '✅';` in `app.js`.\n```js\nconst icon = '🎯';\n```\n⚠️ Check tests!";
const clean = sanitizeCodingPrompt(noisy);
console.log(`[#84 Prompt Hygiene] chars ${noisy.length} -> ${clean.length}, codePreserved=${clean.includes("🎯") && clean.includes("✅")}`);

// 4. Gaming guard check
try {
  const gpu = execFileSync("nvidia-smi", ["--query-gpu=memory.used,memory.free", "--format=csv,noheader,nounits"], { encoding: "utf8" }).trim();
  console.log(`[VRAM Telemetry] used,free MiB = ${gpu}`);
} catch {}
