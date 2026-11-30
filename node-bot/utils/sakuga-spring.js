"use strict";

// Wave 1D #79: Damped harmonic oscillator spring solver with bounded sub-steps
// and reduced-motion compliance for smooth 60 FPS anime micro-VFX.
const SPRING_PRESETS = Object.freeze({
  snappy: { stiffness: 420, damping: 28, mass: 1, restDelta: 0.001, restSpeed: 0.001 },
  bouncy: { stiffness: 320, damping: 14, mass: 1, restDelta: 0.001, restSpeed: 0.001 },
  gentle: { stiffness: 180, damping: 30, mass: 1, restDelta: 0.001, restSpeed: 0.001 },
  impact: { stiffness: 560, damping: 24, mass: 0.9, restDelta: 0.001, restSpeed: 0.001 },
});

function resolveMotionConfig({
  preset = "snappy",
  prefersReducedMotion = false,
  frameBudgetMs = 16.67,
  overrides = {},
} = {}) {
  const base = SPRING_PRESETS[preset] || SPRING_PRESETS.snappy;
  return {
    ...base,
    ...overrides,
    prefersReducedMotion: Boolean(prefersReducedMotion),
    frameBudgetMs: Number(frameBudgetMs) > 0 ? Number(frameBudgetMs) : 16.67,
  };
}

function createSpring(initial = 0, target = initial, config = {}) {
  const cfg = resolveMotionConfig(config);
  const startValue = cfg.prefersReducedMotion ? Number(target) : Number(initial);
  return {
    value: startValue,
    target: Number(target),
    velocity: 0,
    done: Boolean(cfg.prefersReducedMotion) || startValue === Number(target),
    config: cfg,
  };
}

function stepSpring(state, dtSeconds = 1 / 60) {
  if (state.config.prefersReducedMotion) {
    state.value = state.target;
    state.velocity = 0;
    state.done = true;
    return state;
  }
  const safeDt = Math.min(Math.max(Number(dtSeconds) || 0, 0), 1 / 30);
  if (safeDt === 0) return state;

  const { stiffness, damping, mass, restDelta, restSpeed } = state.config;
  const subSteps = safeDt > 1 / 90 ? 2 : 1;
  const h = safeDt / subSteps;

  for (let i = 0; i < subSteps; i += 1) {
    const displacement = state.value - state.target;
    const springForce = -stiffness * displacement;
    const dampingForce = -damping * state.velocity;
    const accel = (springForce + dampingForce) / Math.max(0.1, mass);
    state.velocity += accel * h;
    state.value += state.velocity * h;
  }

  if (
    Math.abs(state.target - state.value) <= restDelta &&
    Math.abs(state.velocity) <= restSpeed
  ) {
    state.value = state.target;
    state.velocity = 0;
    state.done = true;
  } else {
    state.done = false;
  }
  return state;
}

function simulateSpring(initial, target, config = {}, maxSteps = 600, dtSeconds = 1 / 60) {
  const s = createSpring(initial, target, config);
  const samples = [s.value];
  for (let i = 0; i < maxSteps && !s.done; i += 1) {
    stepSpring(s, dtSeconds);
    samples.push(s.value);
  }
  return { finalValue: s.value, settled: s.done, steps: samples.length - 1, samples };
}

function measureStepThroughput(iterations = 10000) {
  const s = createSpring(0, 1, { preset: "bouncy" });
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < iterations; i += 1) {
    if (s.done) s.target = s.target === 1 ? 0 : 1;
    stepSpring(s, 1 / 60);
  }
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
  return { iterations, elapsedMs, usPerStep: (elapsedMs * 1000) / iterations };
}

module.exports = {
  SPRING_PRESETS,
  resolveMotionConfig,
  createSpring,
  stepSpring,
  simulateSpring,
  measureStepThroughput,
};
