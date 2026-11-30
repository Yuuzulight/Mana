"use strict";

// Wave 4 #39: NVIDIA Semantic Data Layer prototype schema glossary & column-meaning resolver
// for `analysis-tool-source.js`. Keeps tool schema unchanged while giving analysis queries
// consistent domain definitions and unit disambiguation.

const DEFAULT_SEMANTIC_GLOSSARY = Object.freeze({
  vram_mib: { unit: "MiB", meaning: "GPU device memory allocation sampled via nvidia-smi / NVML" },
  ttft_ms: { unit: "ms", meaning: "Time to first generated token after prompt submission" },
  ttfa_ms: { unit: "ms", meaning: "Time to first synthesized audio packet from Qwen3-TTS" },
  wer: { unit: "ratio [0..1]", meaning: "Word Error Rate evaluated via Whisper large-v3-turbo" },
  cer: { unit: "ratio [0..1]", meaning: "Character Error Rate for CJK/bilingual speech transcripts" },
  duetbench_pass_rate: { unit: "ratio [0..1]", meaning: "Fraction of deterministic agentic cases passing DuetBench-2" },
});

function createSemanticDataLayer(initialGlossary = DEFAULT_SEMANTIC_GLOSSARY) {
  const entries = new Map();
  for (const [k, v] of Object.entries(initialGlossary || {})) {
    entries.set(String(k).toLowerCase(), { name: k, unit: String(v?.unit || ""), meaning: String(v?.meaning || "") });
  }

  function registerColumn(name, { unit = "", meaning = "" } = {}) {
    const clean = String(name || "").trim();
    if (!clean) throw new Error("column name is required");
    const rec = { name: clean, unit: String(unit), meaning: String(meaning) };
    entries.set(clean.toLowerCase(), rec);
    return rec;
  }

  function resolveColumns(columns = []) {
    return (columns || [])
      .map((col) => entries.get(String(col || "").trim().toLowerCase()))
      .filter(Boolean);
  }

  function formatGlossaryContext(columns = []) {
    const resolved = resolveColumns(columns);
    if (!resolved.length) return "";
    return resolved
      .map((r) => `- ${r.name}${r.unit ? ` (${r.unit})` : ""}: ${r.meaning}`)
      .join("\n");
  }

  return { registerColumn, resolveColumns, formatGlossaryContext, size: () => entries.size };
}

module.exports = {
  DEFAULT_SEMANTIC_GLOSSARY,
  createSemanticDataLayer,
};
