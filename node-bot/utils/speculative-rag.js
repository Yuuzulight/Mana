"use strict";

// Wave 3B #54 Speculative RAG:
// Partition retrieved chunks into diverse perspectives, generate parallel drafts,
// and verify groundedness & confidence to select the strongest answer.

function partitionChunksDiverse(chunks = [], draftCount = 3) {
  const k = Math.max(1, Number(draftCount) || 3);
  const buckets = Array.from({ length: k }, () => []);
  const sorted = [...(chunks || [])].sort((a, b) =>
    String(a?.sessionId || "").localeCompare(String(b?.sessionId || "")),
  );
  sorted.forEach((chunk, idx) => {
    buckets[idx % k].push(chunk);
  });
  return buckets.filter((b) => b.length > 0);
}

async function speculativeRagDraftAndVerify({
  query,
  chunks = [],
  draftCount = 3,
  draftFn,
  verifyFn,
} = {}) {
  if (typeof draftFn !== "function" || typeof verifyFn !== "function") {
    throw new Error("draftFn and verifyFn are required");
  }
  const buckets = partitionChunksDiverse(chunks, draftCount);
  if (!buckets.length) {
    const emptyDraft = await draftFn(query, [], 0);
    return { winner: emptyDraft, candidates: [], draftCount: 0 };
  }

  const drafts = await Promise.all(
    buckets.map(async (subset, idx) => {
      const answer = await draftFn(query, subset, idx);
      return { index: idx, subset, answer };
    }),
  );

  const scored = await Promise.all(
    drafts.map(async (d) => {
      const verdict = await verifyFn(query, d.answer, d.subset);
      const score = Number(verdict?.score ?? verdict ?? 0);
      return {
        ...d,
        score: Number.isFinite(score) ? score : 0,
        grounded: verdict?.grounded !== false,
      };
    }),
  );

  scored.sort((a, b) => Number(b.grounded) - Number(a.grounded) || b.score - a.score);
  return {
    winner: scored[0],
    candidates: scored,
    draftCount: scored.length,
  };
}

module.exports = {
  partitionChunksDiverse,
  speculativeRagDraftAndVerify,
};
