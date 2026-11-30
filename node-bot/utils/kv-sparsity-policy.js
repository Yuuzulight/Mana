"use strict";

// Wave 3A #12 (Quest Dynamic KV Sparsity) & #13 (DuoAttention):
// Exact KV-cache footprint modeling and retrieval/streaming head policies
// so State 1b (131k context) fits strictly <= 2048 MB KV cache on RTX 5080.

const BYTES_PER_ELEMENT = Object.freeze({
  f32: 4,
  f16: 2,
  bf16: 2,
  q8_0: 1.0625,
  q5_1: 0.72,
  q5_0: 0.6875,
  q4_1: 0.5625,
  q4_0: 0.5,
});

function estimateKvCacheMb({
  ctxSize = 131072,
  numLayers = 32,
  numKvHeads = 8,
  headDim = 128,
  kType = "q4_0",
  vType = "q4_0",
  sparsityRatio = 1.0,
} = {}) {
  const tokens = Math.max(1, Number(ctxSize) || 1);
  const kBytes = BYTES_PER_ELEMENT[kType] ?? BYTES_PER_ELEMENT.q4_0;
  const vBytes = BYTES_PER_ELEMENT[vType] ?? BYTES_PER_ELEMENT.q4_0;
  const sparse = Math.min(1.0, Math.max(0.05, Number(sparsityRatio) || 1.0));
  const totalBytes = tokens * numLayers * numKvHeads * headDim * (kBytes + vBytes) * sparse;
  return Number((totalBytes / (1024 * 1024)).toFixed(2));
}

function buildDuoAttentionPolicy({
  ctxSize = 131072,
  sinkTokens = 128,
  recentWindowTokens = 2048,
  retrievalHeadRatio = 0.25,
  questPageSize = 16,
  questTopPages = 64,
} = {}) {
  const safeCtx = Math.max(1, Number(ctxSize) || 131072);
  const ratio = Math.min(1, Math.max(0.05, Number(retrievalHeadRatio) || 0.25));
  const streamingRatio = 1 - ratio;
  const effectiveWindow = Math.min(safeCtx, Math.max(256, Number(sinkTokens) + Number(recentWindowTokens)));
  const questBudgetTokens = Math.min(safeCtx, questPageSize * questTopPages);
  const effectiveDensity =
    ratio * (questBudgetTokens / safeCtx) + streamingRatio * (effectiveWindow / safeCtx);

  return {
    ctxSize: safeCtx,
    sinkTokens,
    recentWindowTokens,
    retrievalHeadRatio: ratio,
    streamingHeadRatio: Number(streamingRatio.toFixed(4)),
    questPageSize,
    questTopPages,
    effectiveSparsityRatio: Number(Math.max(0.05, Math.min(1, effectiveDensity)).toFixed(4)),
  };
}

function selectKvCacheConfigForBudget({
  ctxSize = 131072,
  maxKvMb = 2048,
  modelSpec = { numLayers: 32, numKvHeads: 8, headDim: 128 },
} = {}) {
  const duo = buildDuoAttentionPolicy({ ctxSize });
  const candidates = [
    { kType: "f16", vType: "f16", useSparsity: false },
    { kType: "q8_0", vType: "q8_0", useSparsity: false },
    { kType: "q4_0", vType: "q4_0", useSparsity: false },
    { kType: "q8_0", vType: "q8_0", useSparsity: true },
    { kType: "q4_0", vType: "q4_0", useSparsity: true },
  ];

  for (const c of candidates) {
    const sparsityRatio = c.useSparsity ? duo.effectiveSparsityRatio : 1.0;
    const kvMb = estimateKvCacheMb({
      ctxSize,
      numLayers: modelSpec.numLayers,
      numKvHeads: modelSpec.numKvHeads,
      headDim: modelSpec.headDim,
      kType: c.kType,
      vType: c.vType,
      sparsityRatio,
    });
    if (kvMb <= maxKvMb) {
      return {
        fits: true,
        ctxSize,
        maxKvMb,
        kvMb,
        kType: c.kType,
        vType: c.vType,
        useSparsity: c.useSparsity,
        duoPolicy: c.useSparsity ? duo : null,
      };
    }
  }

  const minKvMb = estimateKvCacheMb({
    ctxSize,
    numLayers: modelSpec.numLayers,
    numKvHeads: modelSpec.numKvHeads,
    headDim: modelSpec.headDim,
    kType: "q4_0",
    vType: "q4_0",
    sparsityRatio: duo.effectiveSparsityRatio,
  });
  return {
    fits: false,
    ctxSize,
    maxKvMb,
    kvMb: minKvMb,
    kType: "q4_0",
    vType: "q4_0",
    useSparsity: true,
    duoPolicy: duo,
  };
}

module.exports = {
  BYTES_PER_ELEMENT,
  estimateKvCacheMb,
  buildDuoAttentionPolicy,
  selectKvCacheConfigForBudget,
};
