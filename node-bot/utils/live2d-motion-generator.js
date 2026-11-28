"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Live2D Cubism .motion3.json segment types (matches CubismMotionFile.cs).
const SEGMENT_TYPE = Object.freeze({
  LINEAR: 0,
  BEZIER: 1,
  STEPPED: 2,
  INVERSE_STEPPED: 3,
});

const VALID_TARGETS = new Set(["Parameter", "PartOpacity"]);

/**
 * Compute smooth cubic-Bezier segments between sequential keyframes `[t, v]`.
 */
function buildBezierCurveSegments(keyframes) {
  if (!Array.isArray(keyframes) || keyframes.length < 2) {
    throw new Error("Curve requires at least 2 keyframes");
  }
  const out = [Number(keyframes[0][0]), Number(keyframes[0][1])];
  for (let i = 1; i < keyframes.length; i += 1) {
    const [t0, v0] = keyframes[i - 1];
    const [t1, v1] = keyframes[i];
    const dt = t1 - t0;
    if (!(dt >= 0)) {
      throw new Error(`Non-monotonic keyframe time at index ${i}: ${t1} < ${t0}`);
    }
    const cx1 = Number((t0 + dt / 3).toFixed(4));
    const cx2 = Number((t0 + (2 * dt) / 3).toFixed(4));
    out.push(SEGMENT_TYPE.BEZIER, cx1, Number(v0), cx2, Number(v1), Number(t1), Number(v1));
  }
  return out;
}

/**
 * Count segments and points inside a `.motion3.json` `Segments` array.
 */
function inspectSegmentsArray(segments) {
  if (!Array.isArray(segments) || segments.length < 2) {
    throw new Error("Segments must have at least an initial [t0, v0] point");
  }
  for (let i = 0; i < segments.length; i += 1) {
    if (typeof segments[i] !== "number" || !Number.isFinite(segments[i])) {
      throw new Error(`Non-finite segment value at index ${i}`);
    }
  }
  let prevTime = segments[0];
  let idx = 2;
  let segmentCount = 0;
  let pointCount = 1;
  while (idx < segments.length) {
    const type = segments[idx];
    idx += 1;
    if (type === SEGMENT_TYPE.BEZIER) {
      if (idx + 5 >= segments.length) {
        throw new Error("Truncated Bezier segment");
      }
      const nextTime = segments[idx + 4];
      if (nextTime < prevTime) {
        throw new Error(`Non-monotonic Bezier timestamp: ${nextTime} < ${prevTime}`);
      }
      prevTime = nextTime;
      idx += 6;
      segmentCount += 1;
      pointCount += 3;
    } else if (
      type === SEGMENT_TYPE.LINEAR ||
      type === SEGMENT_TYPE.STEPPED ||
      type === SEGMENT_TYPE.INVERSE_STEPPED
    ) {
      if (idx + 1 >= segments.length) {
        throw new Error("Truncated Linear/Stepped segment");
      }
      const nextTime = segments[idx];
      if (nextTime < prevTime) {
        throw new Error(`Non-monotonic segment timestamp: ${nextTime} < ${prevTime}`);
      }
      prevTime = nextTime;
      idx += 2;
      segmentCount += 1;
      pointCount += 1;
    } else {
      throw new Error(`Invalid segment type ${type}`);
    }
  }
  return { segmentCount, pointCount };
}

/**
 * Validate a `.motion3.json` object against `CubismMotionFile.cs` invariants.
 */
function validateMotion3Json(doc) {
  const errors = [];
  if (!doc || typeof doc !== "object") {
    return { valid: false, errors: ["Document must be an object"] };
  }
  const meta = doc.Meta;
  if (!meta || typeof meta !== "object") {
    errors.push("Missing Meta object");
  } else {
    if (typeof meta.Duration !== "number" || !Number.isFinite(meta.Duration) || meta.Duration <= 0) {
      errors.push("Meta.Duration must be a finite positive number");
    }
    if (typeof meta.Loop !== "boolean") {
      errors.push("Meta.Loop must be a boolean");
    }
  }
  if (!Array.isArray(doc.Curves) || doc.Curves.length === 0) {
    errors.push("Curves must be a non-empty array");
  } else {
    doc.Curves.forEach((curve, idx) => {
      if (!curve || typeof curve !== "object") {
        errors.push(`Curves[${idx}] must be an object`);
        return;
      }
      if (!VALID_TARGETS.has(curve.Target)) {
        errors.push(`Curves[${idx}].Target invalid: ${curve.Target}`);
      }
      if (typeof curve.Id !== "string" || !curve.Id.trim()) {
        errors.push(`Curves[${idx}].Id must be a non-empty string`);
      }
      try {
        inspectSegmentsArray(curve.Segments);
      } catch (err) {
        errors.push(`Curves[${idx}].Segments invalid: ${err.message}`);
      }
    });
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Build a validated `.motion3.json` object from high-level keyframe curves.
 */
function buildMotion3Json({
  duration,
  fps = 30,
  loop = false,
  fadeInTime = 0.12,
  fadeOutTime = 0.2,
  curves = [],
}) {
  const compiledCurves = curves.map((curve) => {
    const segments = Array.isArray(curve.segments)
      ? curve.segments
      : buildBezierCurveSegments(curve.keyframes);
    return {
      Target: curve.target || "Parameter",
      Id: curve.id,
      Segments: segments,
    };
  });

  let totalSegmentCount = 0;
  let totalPointCount = 0;
  for (const c of compiledCurves) {
    const stats = inspectSegmentsArray(c.Segments);
    totalSegmentCount += stats.segmentCount;
    totalPointCount += stats.pointCount;
  }

  const doc = {
    Version: 3,
    Meta: {
      Duration: Number(duration),
      Fps: Number(fps),
      Loop: Boolean(loop),
      AreBeziersRestricted: true,
      CurveCount: compiledCurves.length,
      TotalSegmentCount: totalSegmentCount,
      TotalPointCount: totalPointCount,
      FadeInTime: Number(fadeInTime),
      FadeOutTime: Number(fadeOutTime),
    },
    Curves: compiledCurves,
  };

  const check = validateMotion3Json(doc);
  if (!check.valid) {
    throw new Error(`Generated invalid motion3.json: ${check.errors.join("; ")}`);
  }
  return doc;
}

const REACTIVE_MOTION_PRESETS = Object.freeze({
  barge_in_flinch: {
    duration: 0.55,
    loop: false,
    fadeInTime: 0.05,
    fadeOutTime: 0.18,
    curves: [
      { id: "ParamAngleY", keyframes: [[0, 0], [0.1, 6.5], [0.28, -2.5], [0.55, 0]] },
      { id: "ParamAngleZ", keyframes: [[0, 0], [0.12, -5.0], [0.35, 1.5], [0.55, 0]] },
      { id: "ParamEyeLOpen", keyframes: [[0, 1], [0.08, 0.2], [0.24, 1.0], [0.55, 1.0]] },
      { id: "ParamEyeROpen", keyframes: [[0, 1], [0.08, 0.2], [0.24, 1.0], [0.55, 1.0]] },
      { id: "ParamBrowLY", keyframes: [[0, 0], [0.1, 0.65], [0.55, 0]] },
      { id: "ParamBrowRY", keyframes: [[0, 0], [0.1, 0.65], [0.55, 0]] },
    ],
  },
  thinking_tilt: {
    duration: 1.6,
    loop: false,
    fadeInTime: 0.2,
    fadeOutTime: 0.3,
    curves: [
      { id: "ParamAngleX", keyframes: [[0, 0], [0.45, -7.5], [1.2, -6.0], [1.6, 0]] },
      { id: "ParamAngleY", keyframes: [[0, 0], [0.45, 4.5], [1.2, 4.0], [1.6, 0]] },
      { id: "ParamAngleZ", keyframes: [[0, 0], [0.45, 9.0], [1.2, 8.0], [1.6, 0]] },
      { id: "ParamBrowLY", keyframes: [[0, 0], [0.4, 0.35], [1.2, 0.3], [1.6, 0]] },
      { id: "ParamBrowRY", keyframes: [[0, 0], [0.4, -0.15], [1.2, -0.1], [1.6, 0]] },
      { id: "ParamBodyAngleX", keyframes: [[0, 0], [0.5, -2.5], [1.6, 0]] },
    ],
  },
  laugh_bounce: {
    duration: 1.2,
    loop: false,
    fadeInTime: 0.1,
    fadeOutTime: 0.25,
    curves: [
      { id: "ParamAngleY", keyframes: [[0, 0], [0.2, 5.0], [0.42, -3.0], [0.65, 4.5], [0.9, -1.5], [1.2, 0]] },
      { id: "ParamBodyAngleZ", keyframes: [[0, 0], [0.22, 3.0], [0.55, -2.5], [0.9, 1.5], [1.2, 0]] },
      { id: "ParamEyeLSmile", keyframes: [[0, 0], [0.18, 0.9], [0.9, 0.85], [1.2, 0]] },
      { id: "ParamEyeRSmile", keyframes: [[0, 0], [0.18, 0.9], [0.9, 0.85], [1.2, 0]] },
      { id: "ParamMouthForm", keyframes: [[0, 0], [0.15, 0.8], [0.95, 0.75], [1.2, 0]] },
      { id: "ParamMouthOpenY", keyframes: [[0, 0], [0.2, 0.65], [0.45, 0.35], [0.7, 0.6], [1.2, 0]] },
    ],
  },
  idle_fidget: {
    duration: 3.2,
    loop: true,
    fadeInTime: 0.3,
    fadeOutTime: 0.3,
    curves: [
      { id: "ParamAngleX", keyframes: [[0, 0], [0.8, 2.5], [1.6, 0], [2.4, -2.5], [3.2, 0]] },
      { id: "ParamAngleZ", keyframes: [[0, 0], [0.9, 2.2], [2.3, -2.2], [3.2, 0]] },
      { id: "ParamBodyAngleX", keyframes: [[0, 0], [1.0, 1.2], [2.2, -1.2], [3.2, 0]] },
      { id: "ParamBreath", keyframes: [[0, 0], [1.6, 0.85], [3.2, 0]] },
    ],
  },
});

function generatePresetMotion(name) {
  const key = String(name || "").trim().toLowerCase();
  const spec = REACTIVE_MOTION_PRESETS[key];
  if (!spec) {
    throw new Error(`Unknown Live2D reactive motion preset: ${name}`);
  }
  return buildMotion3Json(spec);
}

function writeReactiveMotionClips(outputDir) {
  fs.mkdirSync(outputDir, { recursive: true });
  const written = [];
  for (const name of Object.keys(REACTIVE_MOTION_PRESETS)) {
    const doc = generatePresetMotion(name);
    const filePath = path.join(outputDir, `${name}.motion3.json`);
    fs.writeFileSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    written.push({ name, filePath, duration: doc.Meta.Duration, loop: doc.Meta.Loop });
  }
  return written;
}

module.exports = {
  SEGMENT_TYPE,
  REACTIVE_MOTION_PRESETS,
  buildBezierCurveSegments,
  buildMotion3Json,
  validateMotion3Json,
  generatePresetMotion,
  writeReactiveMotionClips,
};
