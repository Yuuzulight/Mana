"use strict";

// Wave 3C #74: StandRig & Fable + Opus Layer Decomposition pipeline verifier.
// Validates PSD/layer manifests and Cubism .model3.json + .motion3.json assets.

const fs = require("node:fs");
const path = require("node:path");
const { validateMotion3Json } = require("../../node-bot/utils/live2d-motion-generator");

const REQUIRED_RIG_LAYERS = Object.freeze([
  "Face",
  "EyeL",
  "EyeR",
  "Mouth",
  "HairFront",
  "Body",
]);

function verifyLayerDecomposition(layerNames = []) {
  const normalized = new Set((layerNames || []).map((n) => String(n || "").trim()));
  const missing = REQUIRED_RIG_LAYERS.filter((req) => !normalized.has(req));
  return {
    ok: missing.length === 0,
    presentCount: normalized.size,
    missingLayers: missing,
  };
}

function verifyModel3Package(model3JsonPath) {
  const errors = [];
  if (!model3JsonPath || !fs.existsSync(model3JsonPath)) {
    return { ok: false, errors: ["model3.json not found"] };
  }
  const baseDir = path.dirname(model3JsonPath);
  const raw = JSON.parse(fs.readFileSync(model3JsonPath, "utf8"));
  const refs = raw.FileReferences || {};

  if (!refs.Moc || !fs.existsSync(path.join(baseDir, refs.Moc))) {
    errors.push(`Missing Moc file: ${refs.Moc || "(unset)"}`);
  }
  if (!Array.isArray(refs.Textures) || refs.Textures.length === 0) {
    errors.push("Missing Textures entries");
  } else {
    for (const tex of refs.Textures) {
      if (!fs.existsSync(path.join(baseDir, tex))) {
        errors.push(`Missing Texture: ${tex}`);
      }
    }
  }
  const motions = refs.Motions || {};
  let checkedMotions = 0;
  for (const entries of Object.values(motions)) {
    if (!Array.isArray(entries)) continue;
    for (const m of entries) {
      if (!m?.File) continue;
      const mPath = path.join(baseDir, m.File);
      if (!fs.existsSync(mPath)) {
        errors.push(`Missing motion clip: ${m.File}`);
        continue;
      }
      const res = validateMotion3Json(JSON.parse(fs.readFileSync(mPath, "utf8")));
      if (!res.valid) {
        errors.push(`Invalid motion ${m.File}: ${res.errors.join("; ")}`);
      }
      checkedMotions += 1;
    }
  }

  return { ok: errors.length === 0, checkedMotions, errors };
}

module.exports = {
  REQUIRED_RIG_LAYERS,
  verifyLayerDecomposition,
  verifyModel3Package,
};
