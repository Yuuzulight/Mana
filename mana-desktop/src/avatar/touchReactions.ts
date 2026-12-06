import type { TouchReactionConfig, TouchReactionEvent } from "./types";

export const REACT_IN = 0.12;
export const REACT_OUT = 0.2;
export const REACT_POKE_FROM = 3;
export const REACT_MANY_FROM = 6;
export const REACT_HOLD_AFTER = 0.8;
export const REACT_GAP = 2.0;

export interface ReactFace {
  id: string;
  shown: number;
  going: boolean;
}

export interface TouchTimes {
  down: number;
  up: number;
  cancel: boolean;
}

export function reactionGoesOn(t: TouchTimes, time: number, gap: number): boolean {
  return !t.cancel && t.up >= t.down && time - t.up <= gap;
}

export function reactionDraw(
  pool: readonly string[],
  last: string | null,
  random: () => number
): string | null {
  if (!pool.length) return null;
  const from =
    pool.length > 1 && last !== null && pool.includes(last)
      ? pool.filter((id) => id !== last)
      : pool;
  return from[Math.min(from.length - 1, Math.floor(random() * from.length))];
}

/**
 * Seamless no-neutral-flash expression crossfade:
 * ramps the incoming expression to `on` in REACT_IN seconds, keeping previous
 * faces at full weight until the new face is fully in, then fades them out in REACT_OUT.
 */
export function stepReactions(
  faces: ReactFace[],
  id: string | null,
  on: number,
  dt: number
): ReactFace[] {
  if (!(dt > 0)) return faces;
  const pick = id !== null && on > 0 ? id : null;
  let list = faces;
  if (pick !== null && list[list.length - 1]?.id !== pick) {
    const k = list.findIndex((f) => f.id === pick);
    list = [
      ...list.filter((_, i) => i !== k),
      { id: pick, shown: k >= 0 ? list[k].shown : 0, going: false },
    ];
  }
  const top = pick !== null ? list[list.length - 1] : null;
  const now = top
    ? on > top.shown
      ? Math.min(on, top.shown + dt / REACT_IN)
      : Math.max(on, top.shown - dt / REACT_OUT)
    : 0;
  const full = !top || now >= on;
  const out: ReactFace[] = [];
  for (const f of list) {
    if (f === top) {
      out.push({ id: f.id, shown: now, going: false });
      continue;
    }
    const going = f.going || full;
    const shown = going ? Math.max(0, f.shown - dt / REACT_OUT) : f.shown;
    if (shown > 0) out.push({ id: f.id, shown, going });
  }
  return out;
}

export const DEFAULT_TOUCH_REACTION: TouchReactionConfig = {
  expression: "shy",
  weight: 0.85,
  tap: 1.2,
  expressions: ["shy", "surprised", "smile"],
  poke: { expression: "surprised", from: 3 },
  many: { expression: "puffed", from: 6 },
  hold: { expression: "shy", after: 0.8 },
  gap: 2.0,
};

export class TouchReactionController {
  config: TouchReactionConfig | null = DEFAULT_TOUCH_REACTION;
  faces: ReactFace[] = [];
  pressCount = 0;
  private runFace: string | null = null;
  private lastOwnFace: string | null = null;
  private holdEmitted = false;
  private activePartId: string | null = null;
  private random: () => number;
  private listeners = new Set<(ev: TouchReactionEvent) => void>();

  constructor(random: () => number = Math.random) {
    this.random = random;
  }

  subscribe(cb: (ev: TouchReactionEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(ev: TouchReactionEvent): void {
    for (const cb of this.listeners) cb(ev);
  }

  onDown(prevTimes: TouchTimes, time: number, partId: string | null): void {
    const cfg = this.config;
    const gap = cfg?.gap ?? REACT_GAP;
    if (!reactionGoesOn(prevTimes, time, gap)) {
      this.pressCount = 1;
      const pool = cfg?.expressions ?? [];
      this.runFace = pool.length ? reactionDraw(pool, this.lastOwnFace, this.random) : null;
      this.lastOwnFace = this.runFace ?? cfg?.expression ?? null;
    } else {
      this.pressCount += 1;
    }
    this.holdEmitted = false;
    this.activePartId = partId;

    const expr = this.pickExpression({ down: time, up: -Infinity, cancel: false }, true, time);
    const manyFrom = cfg?.many?.from ?? REACT_MANY_FROM;
    const pokeFrom = cfg?.poke?.from ?? REACT_POKE_FROM;
    const kind: TouchReactionEvent["kind"] =
      cfg?.many && this.pressCount >= manyFrom
        ? "many"
        : cfg?.poke && this.pressCount >= pokeFrom
          ? "poke"
          : "tap";
    this.emit({ kind, count: this.pressCount, partId, expression: expr });
  }

  pickExpression(t: TouchTimes, held: boolean, time: number): string | null {
    const cfg = this.config;
    if (!cfg) return null;
    const holdAfter = cfg.hold?.after ?? REACT_HOLD_AFTER;
    if (cfg.hold && !t.cancel && (held ? time - t.down : t.up - t.down) >= holdAfter) {
      return cfg.hold.expression;
    }
    const manyFrom = cfg.many?.from ?? REACT_MANY_FROM;
    if (cfg.many && this.pressCount >= manyFrom) {
      return cfg.many.expression;
    }
    const pokeFrom = cfg.poke?.from ?? REACT_POKE_FROM;
    if (cfg.poke && this.pressCount >= pokeFrom) {
      return cfg.poke.expression;
    }
    return this.runFace ?? (cfg.expression || null);
  }

  step(dt: number, time: number, t: TouchTimes, held: boolean, suppressed = false): ReactFace[] {
    const cfg = this.config;
    if (!cfg || suppressed) {
      this.faces = stepReactions(this.faces, null, 0, dt);
      return this.faces;
    }
    const holdAfter = cfg.hold?.after ?? REACT_HOLD_AFTER;
    if (held && cfg.hold && !t.cancel && !this.holdEmitted && time - t.down >= holdAfter) {
      this.holdEmitted = true;
      this.emit({
        kind: "hold",
        count: this.pressCount,
        partId: this.activePartId,
        expression: cfg.hold.expression,
      });
    }
    const id = this.pickExpression(t, held, time);
    const active =
      held || (t.up >= t.down && !t.cancel && time - t.up < (Number.isFinite(cfg.tap) ? cfg.tap : 0));
    const weight = active ? Math.min(1, Math.max(0, cfg.weight)) : 0;
    this.faces = stepReactions(this.faces, id, weight, dt);
    return this.faces;
  }

  get top(): { expression: string; weight: number } | null {
    const f = this.faces[this.faces.length - 1];
    return f ? { expression: f.id, weight: f.shown } : null;
  }

  reset(): void {
    this.faces = [];
    this.pressCount = 0;
    this.runFace = null;
    this.holdEmitted = false;
  }
}
