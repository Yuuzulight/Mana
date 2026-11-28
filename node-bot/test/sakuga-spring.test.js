"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const {
  SPRING_PRESETS,
  createSpring,
  stepSpring,
  simulateSpring,
  measureStepThroughput,
} = require("../utils/sakuga-spring");
const { createSakugaController } = require("../../desktop-client/renderer/sakuga-vfx");

test("#79 spring solver converges across presets, overshoots on bouncy, and handles dt spikes", () => {
  const bouncy = simulateSpring(0, 1, { preset: "bouncy" });
  assert.equal(bouncy.settled, true);
  assert.equal(bouncy.finalValue, 1);
  assert.ok(Math.max(...bouncy.samples) > 1.01, "bouncy preset should overshoot target");

  const gentle = simulateSpring(0, 1, { preset: "gentle" });
  assert.equal(gentle.settled, true);
  assert.equal(gentle.finalValue, 1);
  assert.ok(Math.max(...gentle.samples) <= 1.005, "gentle preset should remain nearly critically damped");

  // Large dt spike (e.g. 5s stall) must clamp without exploding to Infinity/NaN.
  const s = createSpring(0, 1, { preset: "snappy" });
  stepSpring(s, 5.0);
  assert.ok(Number.isFinite(s.value));
  assert.ok(Math.abs(s.value) < 5);
});

test("#79 spring solver honors prefersReducedMotion with instant snap and meets 60 FPS throughput", () => {
  const reduced = simulateSpring(0, 1, { prefersReducedMotion: true });
  assert.equal(reduced.settled, true);
  assert.equal(reduced.steps, 0);
  assert.equal(reduced.finalValue, 1);

  const bench = measureStepThroughput(5000);
  assert.ok(bench.usPerStep < 50, `Expected <50us/step, got ${bench.usPerStep.toFixed(2)}us`);
  assert.ok(Object.keys(SPRING_PRESETS).includes("impact"));
});

test("#79 sakuga-vfx controller caps concurrent particles and respects reduced motion + WebAudio SFX", () => {
  const quiet = createSakugaController({ reducedMotion: true });
  const fakeEl = { style: {} };
  assert.deepEqual(quiet.popElement(fakeEl), { animated: false, frames: 0 });
  assert.equal(fakeEl.style.transform, "scale(1)");
  assert.deepEqual(quiet.triggerSparkleBurst({}, 5), { spawned: 0, skippedReason: "reduced_motion" });
  assert.equal(quiet.playUiSfx("chime"), false);

  let started = 0;
  const fakeAudio = {
    currentTime: 1.5,
    destination: {},
    createOscillator: () => ({
      type: "sine",
      frequency: { setValueAtTime: () => {} },
      connect: () => {},
      start: () => {
        started += 1;
      },
      stop: () => {},
    }),
    createGain: () => ({
      gain: { setValueAtTime: () => {} },
      connect: () => {},
    }),
  };

  const fx = createSakugaController({
    reducedMotion: false,
    maxConcurrentParticles: 8,
    audioContext: fakeAudio,
  });
  const pop = fx.popElement(fakeEl, { preset: "bouncy", peakScale: 1.1 });
  assert.equal(pop.animated, true);
  assert.ok(pop.frames > 1);
  assert.equal(fx.triggerSparkleBurst(null, 5).spawned, 5);
  assert.equal(fx.triggerSparkleBurst(null, 5).spawned, 3);
  assert.deepEqual(fx.triggerSparkleBurst(null, 2), { spawned: 0, skippedReason: "particle_cap" });
  fx.releaseParticles(4);
  assert.equal(fx.getActiveParticles(), 4);
  assert.equal(fx.playUiSfx("confirm"), true);
  assert.equal(started, 1);
});
