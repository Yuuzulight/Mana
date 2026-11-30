"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  REQUIRED_RIG_LAYERS,
  verifyLayerDecomposition,
  verifyModel3Package,
} = require("../../tools/avatar-workbench/verify-rig-pipeline");
const {
  SMOLVLM2_PROFILE,
  createVisionCaptureBridge,
} = require("../vision-capture-bridge");
const { createScreenIntents } = require("../screen-intents");
const { createNeuroBridge } = require("../../plugins/neuro-bridge");
const {
  computeSteeringVectorFromMood,
  buildLlamaControlVectorArgs,
} = require("../mood-store");

test("#74 StandRig & Fable verifier checks required semantic layers and .model3.json + committed motion3 assets", () => {
  assert.equal(verifyLayerDecomposition(REQUIRED_RIG_LAYERS).ok, true);
  const bad = verifyLayerDecomposition(["Face", "Mouth"]);
  assert.equal(bad.ok, false);
  assert.ok(bad.missingLayers.includes("EyeL"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-standrig-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "mana.moc3"), "moc");
    fs.writeFileSync(path.join(tmpDir, "tex0.png"), "png");
    const realClip = path.resolve(__dirname, "../../windows-native-launcher/assets/avatar/motions/idle_fidget.motion3.json");
    fs.copyFileSync(realClip, path.join(tmpDir, "idle_fidget.motion3.json"));
    const m3 = path.join(tmpDir, "mana.model3.json");
    fs.writeFileSync(
      m3,
      JSON.stringify({
        Version: 3,
        FileReferences: {
          Moc: "mana.moc3",
          Textures: ["tex0.png"],
          Motions: { Idle: [{ File: "idle_fidget.motion3.json" }] },
        },
      }),
    );
    const res = verifyModel3Package(m3);
    assert.equal(res.ok, true, res.errors.join("; "));
    assert.equal(res.checkedMotions, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("#75 SmolVLM2 profile fits ~1.38GB State 3 and screen-intents blocks private windows even in low-VRAM gaming", async () => {
  assert.equal(SMOLVLM2_PROFILE.vramGb, 1.38);
  assert.equal(SMOLVLM2_PROFILE.state3Safe, true);

  const bridge = createVisionCaptureBridge();
  const sent = [];
  bridge.setSender((msg) => {
    sent.push(msg);
    queueMicrotask(() => bridge.resolveCapture(msg.requestId, { ok: true }));
    return true;
  });
  const res = await bridge.requestLowVramGlance();
  assert.equal(res.ok, true);
  assert.equal(sent[0].profile, "SmolVLM2-256M");

  const offered = [];
  const intents = createScreenIntents({
    matchIntents: async () => [{ key: "k1", trigger: "ffxiv", text: "Check raid buffs" }],
    offer: (c) => offered.push(c),
    isGaming: () => true,
    allowLowVramGaming: true,
  });
  // Blocked on private window even with allowLowVramGaming
  await intents.check({ app: "bitwarden.exe", title: "Vault", text: "ffxiv secret", gaming: true });
  assert.equal(offered.length, 0);
  // Allowed on public game window
  await intents.check({ app: "ffxiv_dx11.exe", title: "FINAL FANTASY XIV", text: "ffxiv raid", gaming: true });
  assert.equal(offered.length, 1);
});

test("#80 LivLiv neuro-bridge handles register, force, result, and unregister cleanly", () => {
  const frames = [];
  const neuro = createNeuroBridge({ gameName: "FFXIV", send: (f) => frames.push(f) });
  neuro.startup();
  neuro.registerActions([{ name: "emote_wave", description: "Wave at party" }]);
  assert.equal(neuro.listRegistered().length, 1);
  neuro.forceAction({ query: "Greet party", actionNames: ["emote_wave"] });
  neuro.sendActionResult({ id: "req-1", success: true, message: "Waved!" });
  neuro.unregisterActions(["emote_wave"]);
  assert.equal(neuro.listRegistered().length, 0);
  assert.deepEqual(
    frames.map((f) => f.command),
    ["startup", "actions/register", "actions/force", "action/result", "actions/unregister"],
  );
});

test("#82 Activation Steering maps mood bounds and zeros out when coding or frozen", () => {
  const casual = computeSteeringVectorFromMood({ energy: 0.9, sociability: 0.85, stress: 0.1 });
  assert.equal(casual.enabled, true);
  assert.ok(casual.warmth > 0 && casual.warmth <= 0.35);

  const coding = computeSteeringVectorFromMood({ energy: 0.9, sociability: 0.85, stress: 0.1 }, { isCoding: true });
  assert.equal(coding.enabled, false);
  assert.equal(coding.warmth, 0);
  assert.equal(coding.banter, 0);

  const frozen = computeSteeringVectorFromMood({ energy: 0.9, sociability: 0.85, frozen: true });
  assert.equal(frozen.enabled, false);

  const { buildLlamaControlVectorArgs: buildArgs } = require("../utils/activation-steering");
  const args = buildArgs(casual, { warmth: "D:/vec/warmth.gguf" }, () => true, "llama-server.exe");
  assert.deepEqual(args, ["--control-vector-scaled", "D:/vec/warmth.gguf", String(casual.warmth.toFixed(3))]);
});
