"use strict";

// Wave 3C #82: Linear Representation Hypothesis / Activation Steering
// Maps mood-store.js state into bounded llama-server control vectors while strictly
// keeping all coefficients at 0.0 on coding or frozen replies.

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function computeSteeringVectorFromMood(
  moodState = {},
  { isCoding = false, maxMagnitude = 0.35 } = {},
) {
  if (isCoding || moodState?.frozen) {
    return {
      enabled: false,
      warmth: 0,
      banter: 0,
      calmness: 0,
      antiRefusal: 0,
    };
  }
  const energy = Number.isFinite(moodState?.energy) ? moodState.energy : 0.7;
  const sociability = Number.isFinite(moodState?.sociability) ? moodState.sociability : 0.5;
  const stress = Number.isFinite(moodState?.stress) ? moodState.stress : 0.2;

  return {
    enabled: true,
    warmth: Number(clamp((sociability - 0.3) * 0.5, -maxMagnitude, maxMagnitude).toFixed(3)),
    banter: Number(clamp((energy - 0.5) * 0.45 - stress * 0.2, -maxMagnitude, maxMagnitude).toFixed(3)),
    calmness: Number(clamp(stress * 0.5, 0, maxMagnitude).toFixed(3)),
    antiRefusal: 0,
  };
}

function buildLlamaControlVectorArgs(
  steering = {},
  vectorPaths = {},
  supportsFlag = () => false,
  bin = "",
) {
  if (!steering?.enabled || !supportsFlag(bin, "--control-vector-scaled")) {
    return [];
  }
  const args = [];
  for (const [axis, filePath] of Object.entries(vectorPaths || {})) {
    const scale = Number(steering[axis]);
    if (filePath && Number.isFinite(scale) && Math.abs(scale) > 0.005) {
      args.push("--control-vector-scaled", String(filePath), scale.toFixed(3));
    }
  }
  return args;
}

module.exports = {
  computeSteeringVectorFromMood,
  buildLlamaControlVectorArgs,
};
