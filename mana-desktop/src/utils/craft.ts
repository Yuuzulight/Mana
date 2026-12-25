import { prefersReducedMotion } from "./sakugaSpring";

export const HOLD_MS = 2000;
export type Phase = "idle" | "holding" | "pending";
export function advance(phase: Phase, event: "start" | "cancel" | "elapsed" | "reset"): Phase {
  if (event === "reset") return "idle";
  if (phase === "idle" && event === "start") return "holding";
  if (phase === "holding" && event === "elapsed") return "pending";
  if (phase === "holding" && event === "cancel") return "idle";
  return phase;
}

export const outerRadius = (inner: number, padding: number) => inner + padding;
export const tooltipDelay = (now: number, lastClose: number | null) =>
  lastClose !== null && now - lastClose < 300 ? 0 : 450;

export const canWipe = (supported: boolean, reduced = prefersReducedMotion()) =>
  supported && !reduced;
