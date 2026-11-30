// Frontier Item #79: sakuga-vfx damped harmonic spring (exact parity with node-bot/utils/sakuga-spring.js)
export interface SpringState {
  value: number;
  velocity: number;
}

export interface SpringConfig {
  stiffness?: number;
  damping?: number;
  mass?: number;
}

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function stepSpring(
  state: SpringState,
  target: number,
  dtSec: number,
  config: SpringConfig = {}
): SpringState {
  if (prefersReducedMotion()) {
    return { value: target, velocity: 0 };
  }
  const stiffness = config.stiffness ?? 260;
  const damping = config.damping ?? 22;
  const mass = config.mass ?? 1;
  const dt = Math.min(Math.max(dtSec, 0.001), 0.05);

  const force = -stiffness * (state.value - target);
  const dampingForce = -damping * state.velocity;
  const accel = (force + dampingForce) / mass;
  const velocity = state.velocity + accel * dt;
  const value = state.value + velocity * dt;
  return { value, velocity };
}
