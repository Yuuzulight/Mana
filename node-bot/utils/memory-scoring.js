"use strict";

// Wave 1C #56: Generative Agents Memory Stream Scoring & Reflections.
// Unified recency * importance * relevance scoring and reflection synthesis
// shared across proactive.js, check-ins.js, and relationship-store.js.

function scoreMemoryItem({
  recencyHours = 0,
  importance = 0.5,
  relevance = 0.5,
  weights = { recency: 0.3, importance: 0.35, relevance: 0.35 },
  decayRate = 0.995,
} = {}) {
  const hours = Math.max(0, Number(recencyHours) || 0);
  const imp = Math.max(0, Math.min(1, Number(importance) || 0));
  const rel = Math.max(0, Math.min(1, Number(relevance) || 0));
  const recency = decayRate ** hours;
  const score = (weights.recency * recency) + (weights.importance * imp) + (weights.relevance * rel);
  return Math.round(score * 10000) / 10000;
}

function rankMemoryItems(items = [], opts = {}) {
  return [...(Array.isArray(items) ? items : [])]
    .map((item) => ({ ...item, score: scoreMemoryItem({ ...opts, ...item }) }))
    .sort((a, b) => b.score - a.score);
}

function synthesizeReflectionCandidates(memories = [], { importanceThreshold = 2.5, maxReflections = 3 } = {}) {
  const list = Array.isArray(memories) ? memories : [];
  let sum = 0;
  const recentHigh = [];
  for (const m of list) {
    const imp = Math.max(0, Number(m?.importance ?? 0.5));
    sum += imp;
    if (imp >= 0.6) recentHigh.push(m);
  }
  if (sum < importanceThreshold || !recentHigh.length) {
    return { triggered: false, accumulatedImportance: Math.round(sum * 100) / 100, candidates: [] };
  }
  const byTag = new Map();
  for (const m of recentHigh) {
    const key = String(m.topic || m.category || m.kind || "general");
    (byTag.get(key) || byTag.set(key, []).get(key)).push(m.text || m.summary || String(m));
  }
  const candidates = [...byTag.entries()]
    .slice(0, maxReflections)
    .map(([topic, items]) => ({
      topic,
      evidenceCount: items.length,
      summary: `Pattern across ${items.length} recent ${topic} moments: ${items.slice(-2).map((s) => String(s).slice(0, 80)).join("; ")}`,
    }));
  return { triggered: true, accumulatedImportance: Math.round(sum * 100) / 100, candidates };
}

module.exports = {
  scoreMemoryItem,
  rankMemoryItems,
  synthesizeReflectionCandidates,
};
