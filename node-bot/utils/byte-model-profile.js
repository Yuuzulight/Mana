"use strict";

// Wave 3A #21: Breaking the Token Ceiling — End-Of-Token 1B Byte Model profile
// Evaluates ultra-light ~0.8 GB State 3 (FFXIV gaming) replacement for Qwen3.5-4B (2.31 GB).

const BYTE_MODEL_PROFILE = Object.freeze({
  id: "byte-1b-eot",
  name: "End-Of-Token 1B Byte Model",
  weightsGb: 0.8,
  weightsMb: 819,
  baselineModel: "Qwen3.5-4B-IQ4_XS",
  baselineWeightsGb: 2.31,
  state3SavingsGb: 1.51,
  recommendedCtx: 8192,
  kvCacheMb: 128,
});

function encodeUtf8ByteChunks(text, maxBytes = 512) {
  const buf = Buffer.from(String(text || ""), "utf8");
  const limit = Math.max(4, Number(maxBytes) || 512);
  const chunks = [];
  let offset = 0;
  while (offset < buf.length) {
    let end = Math.min(buf.length, offset + limit);
    // Do not split multi-byte UTF-8 continuation bytes (10xxxxxx)
    while (end < buf.length && (buf[end] & 0xc0) === 0x80 && end > offset) {
      end -= 1;
    }
    if (end === offset) end = Math.min(buf.length, offset + limit);
    chunks.push(buf.subarray(offset, end));
    offset = end;
  }
  return chunks;
}

function evaluateState3GamingFit({
  activeStackGb = 3.9,
  candidateGb = BYTE_MODEL_PROFILE.weightsGb,
  state3CeilingGb = 6.0,
} = {}) {
  const totalManaGb = Number((Number(activeStackGb) + Number(candidateGb)).toFixed(2));
  const ok = totalManaGb <= state3CeilingGb;
  return {
    ok,
    candidateGb: Number(candidateGb),
    activeStackGb: Number(activeStackGb),
    totalManaGb,
    state3CeilingGb,
    remainingForGameGb: Number((15.92 - totalManaGb).toFixed(2)),
    savingsVsBaselineGb: Number((BYTE_MODEL_PROFILE.baselineWeightsGb - Number(candidateGb)).toFixed(2)),
  };
}

module.exports = {
  BYTE_MODEL_PROFILE,
  encodeUtf8ByteChunks,
  evaluateState3GamingFit,
};
