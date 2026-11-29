"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  REACTIVE_MOTION_PRESETS,
  buildMotion3Json,
  validateMotion3Json,
  generatePresetMotion,
  writeReactiveMotionClips,
} = require("../utils/live2d-motion-generator");
const {
  REACTIVE_MOTION_CLIPS,
  createExpressionToolSource,
} = require("../ai/expression-tool-source");

test("#72 generates valid .motion3.json documents for all 4 reactive presets", () => {
  for (const name of Object.keys(REACTIVE_MOTION_PRESETS)) {
    const doc = generatePresetMotion(name);
    const check = validateMotion3Json(doc);
    assert.equal(check.valid, true, `${name} validation errors: ${check.errors.join(", ")}`);
    assert.equal(doc.Version, 3);
    assert.ok(doc.Meta.Duration > 0);
    assert.equal(doc.Meta.CurveCount, doc.Curves.length);
  }
  assert.equal(generatePresetMotion("idle_fidget").Meta.Loop, true);
  assert.equal(generatePresetMotion("barge_in_flinch").Meta.Loop, false);
});

test("#72 validateMotion3Json rejects malformed curves, NaN values, and non-monotonic timestamps", () => {
  const valid = generatePresetMotion("thinking_tilt");
  assert.equal(validateMotion3Json(valid).valid, true);

  const badTarget = structuredClone(valid);
  badTarget.Curves[0].Target = "UnknownTarget";
  assert.equal(validateMotion3Json(badTarget).valid, false);

  const badNaN = structuredClone(valid);
  badNaN.Curves[0].Segments[1] = Number.NaN;
  assert.equal(validateMotion3Json(badNaN).valid, false);

  const badMono = structuredClone(valid);
  badMono.Curves[0].Segments = [0, 0, 0, 1.0, 5, 0, 0.5, 2];
  const monoRes = validateMotion3Json(badMono);
  assert.equal(monoRes.valid, false);
  assert.match(monoRes.errors.join(" "), /Non-monotonic/);

  assert.throws(
    () =>
      buildMotion3Json({
        duration: 1,
        curves: [{ id: "ParamAngleX", keyframes: [[0, 0], [0.5, 1], [0.2, 2]] }],
      }),
    /Non-monotonic/,
  );
});

test("#72 writes reactive clips on disk cleanly and matches windows-native-launcher assets", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-motions-"));
  try {
    const written = writeReactiveMotionClips(tmpDir);
    assert.equal(written.length, 4);
    for (const item of written) {
      const parsed = JSON.parse(fs.readFileSync(item.filePath, "utf8"));
      assert.equal(validateMotion3Json(parsed).valid, true);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const repoMotionsDir = path.resolve(__dirname, "../../windows-native-launcher/assets/avatar/motions");
  for (const clip of REACTIVE_MOTION_CLIPS) {
    const p = path.join(repoMotionsDir, `${clip}.motion3.json`);
    assert.equal(fs.existsSync(p), true, `Missing committed asset: ${p}`);
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    assert.equal(validateMotion3Json(parsed).valid, true);
  }
});

test("#72 expression__play_motion validates clip names and flags known presets", async () => {
  const source = createExpressionToolSource();
  const res = JSON.parse(
    await source.executeTool("expression__play_motion", { clip: "  Thinking_Tilt " }),
  );
  assert.deepEqual(res, {
    ok: true,
    motion: "thinking_tilt",
    file: "thinking_tilt.motion3.json",
    preset: true,
  });

  await assert.rejects(
    () => source.executeTool("expression__play_motion", { clip: "../bad" }),
    /clip is required/,
  );
  await assert.rejects(
    () => source.executeTool("expression__play_motion", {}),
    /clip is required/,
  );
});
