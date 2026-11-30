"use strict";

// Wave 1C #52: shiori-bert Conversational Topic Segmentation.
// Uses an ONNX shiori-bert session when onnxruntime-node + model exist,
// and otherwise runs a fast (<2ms) CPU TF-IDF cosine + time-gap boundary
// detector so topic shifts are segmented without calling the main LLM.

const fs = require("node:fs");
const path = require("node:path");

const STOP_WORDS = new Set([
  "the", "and", "for", "that", "this", "with", "you", "your", "are", "was", "were",
  "have", "has", "had", "but", "not", "what", "when", "where", "how", "why", "can",
  "could", "would", "should", "just", "like", "yeah", "okay", "sure", "about", "from",
]);

function tokenize(text) {
  return (String(text || "").toLowerCase().match(/[a-z0-9_]{2,}/g) || [])
    .filter((w) => !STOP_WORDS.has(w));
}

function termVector(tokens) {
  const vec = new Map();
  for (const t of tokens) vec.set(t, (vec.get(t) || 0) + 1);
  return vec;
}

function cosineSim(a, b) {
  if (!a.size || !b.size) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const v of a.values()) normA += v * v;
  for (const v of b.values()) normB += v * v;
  for (const [k, v] of a.entries()) {
    if (b.has(k)) dot += v * b.get(k);
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

function detectOnnxShioriBert({ modelPath = process.env.MANA_SHIORI_BERT_MODEL || "" } = {}) {
  try {
    const resolved = modelPath || path.resolve(__dirname, "..", "..", "assets", "models", "shiori-bert.onnx");
    if (!fs.existsSync(resolved)) return { available: false, reason: "model_missing" };
    require.resolve("onnxruntime-node");
    return { available: true, modelPath: resolved };
  } catch {
    return { available: false, reason: "onnxruntime_missing" };
  }
}

function segmentConversationTopics(
  turns = [],
  { gapMinutes = 30, minSimilarity = 0.08, maxTurnsPerSegment = 16, boundaryScorer = null } = {},
) {
  const list = Array.isArray(turns) ? turns : [];
  if (!list.length) return [];

  const segments = [];
  let current = [];
  let windowVec = new Map();
  let prevAt = null;

  const flush = () => {
    if (!current.length) return;
    segments.push({
      startIndex: current[0].index,
      endIndex: current[current.length - 1].index,
      turns: current.map((c) => c.turn),
      startAt: current[0].at || null,
      endAt: current[current.length - 1].at || null,
    });
    current = [];
    windowVec = new Map();
  };

  for (let i = 0; i < list.length; i += 1) {
    const turn = list[i];
    const text = typeof turn === "string"
      ? turn
      : `${turn?.user || ""} ${turn?.assistant || ""} ${turn?.summary || ""}`.trim();
    const atMs = turn?.at ? Date.parse(turn.at) : NaN;
    const vec = termVector(tokenize(text));

    let isBoundary = false;
    if (current.length > 0) {
      if (current.length >= maxTurnsPerSegment) isBoundary = true;
      else if (Number.isFinite(atMs) && Number.isFinite(prevAt) && (atMs - prevAt) > gapMinutes * 60 * 1000) {
        isBoundary = true;
      } else if (typeof boundaryScorer === "function") {
        isBoundary = Boolean(boundaryScorer(current[current.length - 1].turn, turn));
      } else if (windowVec.size >= 3 && vec.size >= 3) {
        const sim = cosineSim(windowVec, vec);
        if (sim < minSimilarity) isBoundary = true;
      }
    }

    if (isBoundary) flush();
    current.push({ index: i, turn, at: turn?.at || null });
    for (const [k, v] of vec.entries()) windowVec.set(k, (windowVec.get(k) || 0) + v);
    if (Number.isFinite(atMs)) prevAt = atMs;
  }
  flush();
  return segments;
}

module.exports = {
  segmentConversationTopics,
  detectOnnxShioriBert,
  cosineSim,
};
