"use strict";

const VOICE_THRESHOLDS = Object.freeze({
  MAX_WER: 0.045,
  MAX_CER: 0.03,
  MAX_TTFA_MS: 300,
  MAX_VRAM_GB: 3.0,
  MIN_SPEAKER_SIM: 0.85,
});

const DROPPED_VOICE_RE = /\b(fish(?:\s*speech)?|kokoro)\b/i;

function evaluateVoiceCandidate(candidate, measured = null, baseline = null) {
  const name = String(candidate?.name || "");
  if (DROPPED_VOICE_RE.test(name)) {
    return {
      id: candidate.id,
      name,
      track: "voice",
      status: "REJECTED",
      promoted: false,
      reason: "permanently_dropped_voice_lock",
    };
  }

  const maxVramGb = baseline?.vramGb ?? VOICE_THRESHOLDS.MAX_VRAM_GB;
  const vramGb = Number(measured?.vramGb ?? candidate?.vramGb ?? 99);
  const vramOk = Number.isFinite(vramGb) && vramGb <= maxVramGb;

  if (!measured) {
    if (!vramOk) {
      return {
        id: candidate.id,
        name,
        track: "voice",
        status: "REJECTED",
        promoted: false,
        vramGb,
        reason: `Estimated VRAM ${vramGb.toFixed(2)} GB exceeds Qwen3-TTS ${maxVramGb.toFixed(2)} GB State 1 ceiling`,
      };
    }
    return {
      id: candidate.id,
      name,
      track: "voice",
      status: "BENCHMARKED",
      promoted: false,
      vramGb,
      reason: "Fits <=3.0 GB State 1 voice cap; live Whisper WER/CER/TTFA gate deferred until Gaming Guard clears",
    };
  }

  const failures = [];
  if (!(measured.wer <= VOICE_THRESHOLDS.MAX_WER)) failures.push(`WER ${(measured.wer * 100).toFixed(2)}% > 4.5%`);
  if (!(measured.cer <= VOICE_THRESHOLDS.MAX_CER)) failures.push(`CER ${(measured.cer * 100).toFixed(2)}% > 3.0%`);
  if (!(measured.ttfaMs <= VOICE_THRESHOLDS.MAX_TTFA_MS)) failures.push(`TTFA ${measured.ttfaMs}ms > 300ms`);
  if (!(measured.speakerSim >= (baseline?.speakerSim ?? VOICE_THRESHOLDS.MIN_SPEAKER_SIM))) {
    failures.push(`speakerSim ${measured.speakerSim} < threshold`);
  }
  if (!vramOk) failures.push(`VRAM ${vramGb}GB > ${maxVramGb}GB`);

  return {
    id: candidate.id,
    name,
    track: "voice",
    status: failures.length === 0 ? "ADOPTED" : "REJECTED",
    promoted: failures.length === 0,
    vramGb,
    measured,
    reason: failures.length === 0 ? "Beats Qwen3-TTS across all gated metrics" : failures.join("; "),
  };
}

function runVoiceShootout(manifest, opts = {}) {
  const baseline = manifest.baselines?.voice || {};
  const voiceCandidates = (manifest.candidates || []).filter((c) => c.track === "voice");
  const measuredById = opts.measuredById || {};
  return {
    track: "voice",
    baseline,
    thresholds: VOICE_THRESHOLDS,
    results: voiceCandidates.map((c) => evaluateVoiceCandidate(c, measuredById[c.id] || null, baseline)),
  };
}

module.exports = {
  VOICE_THRESHOLDS,
  evaluateVoiceCandidate,
  runVoiceShootout,
};
