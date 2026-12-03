import type { EarPartDef, SharedSoftDef, SoftPartDef } from "./types";

export const CHEEK_DEFAULTS = {
  core: 0.4,
  hz: 5,
  damp: 0.3,
  reachRatio: 0.16,
  inward: 0.4,
  press: 0.45,
  squish: 0.5,
} as const;

export const HOLD_HZ = 9;
export const HOLD_DAMP = 0.85;
export const PRESS_IN_HZ = 14;
export const PRESS_IN_DAMP = 0.9;
export const MIN_PRESS = 0.09;
export const DRAG_SLOP = 4;
export const TAKE = 0.15;
export const DENT_R = 0.4;
export const DENT_MAX = 0.9;
export const FOLD_SHARE = 0.65;
export const BEND_MAX = 0.95;
export const HOLD_LOST = 10;
export const CAP_WAYS = 32;

const REST_PX = 1e-4;
const REST_PX_SPEED = 1e-3;

const CAP_COS = Float64Array.from({ length: CAP_WAYS }, (_, k) =>
  Math.cos((2 * Math.PI * k) / CAP_WAYS)
);
const CAP_SIN = Float64Array.from({ length: CAP_WAYS }, (_, k) =>
  Math.sin((2 * Math.PI * k) / CAP_WAYS)
);

export interface DecodedMask {
  x0: number;
  y0: number;
  step: number;
  w: number;
  h: number;
  data: Uint8Array;
}

export interface NormalizedShared {
  cuts: { axis: "x" | "y"; from: number; to: number }[];
  pins: { line: [number, number][]; near: number; far: number }[];
  mask: DecodedMask | null;
  avoid: string[];
}

export interface NormalizedCheek extends NormalizedShared {
  kind: "cheek";
  id: string;
  center: [number, number];
  radius: [number, number];
  core: number;
  hz: number;
  damp: number;
  reach: number;
  inward: number;
  press: number;
  squish: number;
}

export interface NormalizedEar extends NormalizedShared {
  kind: "ear";
  id: string;
  spine: [number, number][];
  width: [number, number];
  feather: number;
  bend: number;
  hz: number;
  damp: number;
  drive: number;
  max_angle: number;
}

export type NormalizedPart = NormalizedCheek | NormalizedEar;

export interface SoftField {
  at(x: number, y: number): number;
  env?(x: number, y: number): number;
  box: [number, number, number, number];
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function smoothstep(e0: number, e1: number, x: number): number {
  if (!(e1 > e0)) return x < e0 ? 0 : 1;
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function lineDist(x: number, y: number, line: [number, number][]): number {
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    const ax = line[i - 1][0];
    const ay = line[i - 1][1];
    const vx = line[i][0] - ax;
    const vy = line[i][1] - ay;
    const l2 = vx * vx + vy * vy;
    const t = l2 > 0 ? clamp(((x - ax) * vx + (y - ay) * vy) / l2, 0, 1) : 0;
    const dx = x - ax - t * vx;
    const dy = y - ay - t * vy;
    best = Math.min(best, Math.hypot(dx, dy));
  }
  return best;
}

function decodeBase64(b64: string): Uint8Array | null {
  try {
    const raw = atob(b64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function maskAt(m: DecodedMask, x: number, y: number): number {
  const fx = clamp((x - m.x0) / m.step, 0, m.w - 1);
  const fy = clamp((y - m.y0) / m.step, 0, m.h - 1);
  const i = Math.min(Math.max(0, m.w - 2), Math.floor(fx));
  const j = Math.min(Math.max(0, m.h - 2), Math.floor(fy));
  const u = m.w > 1 ? fx - i : 0;
  const v = m.h > 1 ? fy - j : 0;
  const i2 = Math.min(m.w - 1, i + 1);
  const j2 = Math.min(m.h - 1, j + 1);
  const D = m.data;
  const a = D[j * m.w + i];
  const b = D[j * m.w + i2];
  const c = D[j2 * m.w + i];
  const e = D[j2 * m.w + i2];
  return ((a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + e * u) * v) / 255;
}

export function sharedWeightAt(s: NormalizedShared, x: number, y: number): number {
  let w = 1;
  for (const c of s.cuts) {
    const v = c.axis === "x" ? x : y;
    w *= c.from < c.to ? smoothstep(c.from, c.to, v) : 1 - smoothstep(c.to, c.from, v);
    if (w <= 0) return 0;
  }
  for (const p of s.pins) {
    w *= smoothstep(p.near, p.far, lineDist(x, y, p.line));
    if (w <= 0) return 0;
  }
  if (s.mask) {
    w *= maskAt(s.mask, x, y);
  }
  return w;
}

function normalizeShared(def: SharedSoftDef): NormalizedShared {
  let mask: DecodedMask | null = null;
  if (def.mask) {
    const [w, h] = def.mask.size;
    const bytes = decodeBase64(def.mask.data);
    if (bytes && bytes.length === w * h && w >= 1 && h >= 1) {
      mask = {
        x0: def.mask.origin[0],
        y0: def.mask.origin[1],
        step: clamp(def.mask.step, 2, 64),
        w,
        h,
        data: bytes,
      };
    }
  }
  return {
    cuts: (def.cuts ?? []).filter((c) => c.from !== c.to),
    pins: (def.pins ?? []).filter((p) => p.line.length >= 2 && p.far > p.near),
    mask,
    avoid: [...new Set(def.avoid ?? [])],
  };
}

export function normalizePart(def: SoftPartDef, canvasSide = 1024): NormalizedPart {
  const shared = normalizeShared(def);
  if (def.kind === "cheek") {
    const rx = clamp(def.radius[0], 1, canvasSide);
    const ry = clamp(def.radius[1], 1, canvasSide);
    return {
      ...shared,
      kind: "cheek",
      id: def.id,
      center: [def.center[0], def.center[1]],
      radius: [rx, ry],
      core: clamp(def.core ?? CHEEK_DEFAULTS.core, 0.05, 0.95),
      hz: clamp(def.hz ?? CHEEK_DEFAULTS.hz, 0.5, 20),
      damp: clamp(def.damp ?? CHEEK_DEFAULTS.damp, 0.05, 2),
      reach: clamp(def.reach ?? CHEEK_DEFAULTS.reachRatio * rx, 1, canvasSide),
      inward: clamp(def.inward ?? CHEEK_DEFAULTS.inward, 0, 1),
      press: clamp(def.press ?? CHEEK_DEFAULTS.press, 0, 1),
      squish: clamp(def.squish ?? CHEEK_DEFAULTS.squish, 0, 1),
    };
  }
  const ear = def as EarPartDef;
  return {
    ...shared,
    kind: "ear",
    id: ear.id,
    spine: ear.spine.map(([x, y]) => [x, y]),
    width: [clamp(ear.width[0], 1, canvasSide), clamp(ear.width[1], 1, canvasSide)],
    feather: clamp(ear.feather ?? 0.35, 0, 2),
    bend: clamp(ear.bend ?? 1, 0.05, 1),
    hz: clamp(ear.hz ?? 5, 0.5, 20),
    damp: clamp(ear.damp ?? 0.5, 0.05, 2),
    drive: clamp(ear.drive ?? 4, 0, 20),
    max_angle: clamp(ear.max_angle ?? 12, 0, 45),
  };
}

export function cheekEnv(c: NormalizedCheek, x: number, y: number): number {
  const q = Math.hypot((x - c.center[0]) / c.radius[0], (y - c.center[1]) / c.radius[1]);
  if (q >= 1) return 0;
  const w = 1 - smoothstep(0.8, 1, q);
  return w > 0 ? w * sharedWeightAt(c, x, y) : 0;
}

export function cheekField(c: NormalizedCheek): SoftField {
  const [cx, cy] = c.center;
  const [rx, ry] = c.radius;
  return {
    box: [cx - rx, cy - ry, cx + rx, cy + ry],
    at(x: number, y: number) {
      const q = Math.hypot((x - cx) / rx, (y - cy) / ry);
      if (q >= 1) return 0;
      const w = 1 - smoothstep(c.core, 1, q);
      return w > 0 ? w * sharedWeightAt(c, x, y) : 0;
    },
    env(x: number, y: number) {
      return cheekEnv(c, x, y);
    },
  };
}

/** Inverse barycentric hit-test: maps a deformed-frame point (X, Y) back to rest-pose coordinates. */
export function restOn(
  rest: ArrayLike<number>,
  out: ArrayLike<number>,
  tri: ArrayLike<number>,
  X: number,
  Y: number
): [number, number] | null {
  for (let i = 0; i + 2 < tri.length; i += 3) {
    const a = 2 * tri[i];
    const b = 2 * tri[i + 1];
    const c = 2 * tri[i + 2];
    const ax = out[a];
    const ay = out[a + 1];
    const bx = out[b];
    const by = out[b + 1];
    const cx = out[c];
    const cy = out[c + 1];
    if (
      (X < ax && X < bx && X < cx) ||
      (X > ax && X > bx && X > cx) ||
      (Y < ay && Y < by && Y < cy) ||
      (Y > ay && Y > by && Y > cy)
    ) {
      continue;
    }
    const d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
    if (Math.abs(d) < 1e-6) continue;
    const u = ((by - cy) * (X - cx) + (cx - bx) * (Y - cy)) / d;
    const v = ((cy - ay) * (X - cx) + (ax - cx) * (Y - cy)) / d;
    const w = 1 - u - v;
    if (u < -1e-4 || v < -1e-4 || w < -1e-4) continue;
    return [
      u * rest[a] + v * rest[b] + w * rest[c],
      u * rest[a + 1] + v * rest[b + 1] + w * rest[c + 1],
    ];
  }
  return null;
}

/** Softly caps drag (dx, dy) via tanh at `reach`, with asymmetric stiffness `inward` toward face midline `dir`. */
export function dragCap(
  dx: number,
  dy: number,
  dir: [number, number],
  reach: number,
  inward: number
): [number, number] {
  const k = Math.max(1e-3, inward);
  const a = dx * dir[0] + dy * dir[1];
  const tx = dx - a * dir[0];
  const ty = dy - a * dir[1];
  const ia = a > 0 ? a / k : a;
  const L = Math.hypot(ia, tx, ty);
  if (!(L > 1e-6) || !(reach > 0)) return [0, 0];
  const c = (reach * Math.tanh(L / reach)) / L;
  const ca = ia * c * (a > 0 ? k : 1);
  return [ca * dir[0] + tx * c, ca * dir[1] + ty * c];
}

/** Steepest scalar gradient |grad w| over a triangle mesh. */
export function meshSlope(
  rest: ArrayLike<number>,
  tri: ArrayLike<number>,
  w: ArrayLike<number>
): number {
  let g = 0;
  for (let t = 0; t + 2 < tri.length; t += 3) {
    const a = tri[t];
    const b = tri[t + 1];
    const c = tri[t + 2];
    const wa = w[a];
    const wb = w[b];
    const wc = w[c];
    if (wa === wb && wb === wc) continue;
    const ax = rest[2 * a];
    const ay = rest[2 * a + 1];
    const ux = rest[2 * b] - ax;
    const uy = rest[2 * b + 1] - ay;
    const vx = rest[2 * c] - ax;
    const vy = rest[2 * c + 1] - ay;
    const det = ux * vy - uy * vx;
    if (!(Math.abs(det) > 1e-9)) continue;
    const db = wb - wa;
    const dc = wc - wa;
    const gx = (db * vy - dc * uy) / det;
    const gy = (dc * ux - db * vx) / det;
    g = Math.max(g, Math.hypot(gx, gy));
  }
  return g;
}

export function foldCap(slope: number): number {
  return slope > 0 ? FOLD_SHARE / slope : Infinity;
}

/** Computes directional negative slope -(u · grad w) across 32 compass directions. */
export function pullSlopes(
  rest: ArrayLike<number>,
  tri: ArrayLike<number>,
  w: ArrayLike<number>,
  out: Float64Array = new Float64Array(CAP_WAYS)
): Float64Array {
  for (let t = 0; t + 2 < tri.length; t += 3) {
    const a = tri[t];
    const b = tri[t + 1];
    const c = tri[t + 2];
    const wa = w[a];
    const wb = w[b];
    const wc = w[c];
    if (wa === wb && wb === wc) continue;
    const ax = rest[2 * a];
    const ay = rest[2 * a + 1];
    const ux = rest[2 * b] - ax;
    const uy = rest[2 * b + 1] - ay;
    const vx = rest[2 * c] - ax;
    const vy = rest[2 * c + 1] - ay;
    const det = ux * vy - uy * vx;
    if (!(Math.abs(det) > 1e-9)) continue;
    const db = wb - wa;
    const dc = wc - wa;
    const gx = (db * vy - dc * uy) / det;
    const gy = (dc * ux - db * vx) / det;
    for (let k = 0; k < CAP_WAYS; k++) {
      const s = -(gx * CAP_COS[k] + gy * CAP_SIN[k]);
      if (s > out[k]) out[k] = s;
    }
  }
  return out;
}

export function capAlong(
  caps: { cap: number; caps: Float64Array | null },
  dx: number,
  dy: number
): number {
  if (!caps.caps || !(dx * dx + dy * dy > 1e-12)) return caps.cap;
  const a = ((((Math.atan2(dy, dx) / (2 * Math.PI)) % 1) + 1) % 1) * CAP_WAYS;
  const i0 = Math.floor(a) % CAP_WAYS;
  const i1 = (i0 + 1) % CAP_WAYS;
  return Math.max(caps.cap, Math.min(caps.caps[i0], caps.caps[i1]));
}

/** Computes largest Jacobian singular value of a unit-strength Gaussian dent across all mesh triangles. */
export function dentNorm(
  rest: ArrayLike<number>,
  tri: ArrayLike<number>,
  env: ArrayLike<number>,
  at: [number, number],
  rp: number
): number {
  const n = rest.length / 2;
  const dx = new Float64Array(n);
  const dy = new Float64Array(n);
  const r2 = rp * rp;
  for (let i = 0; i < n; i++) {
    if (!(env[i] > 0)) continue;
    const qx = rest[2 * i] - at[0];
    const qy = rest[2 * i + 1] - at[1];
    const g = env[i] * Math.exp(-(qx * qx + qy * qy) / r2);
    dx[i] = -g * qx;
    dy[i] = -g * qy;
  }
  let most = 0;
  for (let t = 0; t + 2 < tri.length; t += 3) {
    const a = tri[t];
    const b = tri[t + 1];
    const c = tri[t + 2];
    if (!env[a] && !env[b] && !env[c]) continue;
    const ax = rest[2 * a];
    const ay = rest[2 * a + 1];
    const ux = rest[2 * b] - ax;
    const uy = rest[2 * b + 1] - ay;
    const vx = rest[2 * c] - ax;
    const vy = rest[2 * c + 1] - ay;
    const det = ux * vy - uy * vx;
    if (!(Math.abs(det) > 1e-9)) continue;
    const gx = (f: Float64Array) => ((f[b] - f[a]) * vy - (f[c] - f[a]) * uy) / det;
    const gy = (f: Float64Array) => ((f[c] - f[a]) * ux - (f[b] - f[a]) * vx) / det;
    const m00 = gx(dx);
    const m01 = gy(dx);
    const m10 = gx(dy);
    const m11 = gy(dy);
    const T = m00 * m00 + m01 * m01 + m10 * m10 + m11 * m11;
    const D = m00 * m11 - m01 * m10;
    most = Math.max(most, Math.sqrt((T + Math.sqrt(Math.max(0, T * T - 4 * D * D))) / 2));
  }
  return most;
}

export function substeps(w: number, z: number, dt: number): number {
  const a = w * w * dt * dt;
  const b = 2 * z * w * dt;
  let n = 1;
  while (a / (n * n) + (2 * b) / n > 1 && n < 32) n++;
  return n;
}

export interface CheekRun {
  def: NormalizedCheek;
  field: SoftField;
  dir: [number, number];
  x: [number, number];
  u: [number, number];
  shown: [number, number, number]; // [dx, dy, dent]
  press: number;
  pv: number;
  pressAt: [number, number];
  cap: number;
  caps: Float64Array | null;
  dentNorm: number;
  hold: {
    on: boolean;
    at: [number, number];
    drag: [number, number];
    moved: boolean;
    t0: number;
    up: number;
    cancel: boolean;
    last: number;
  };
}

function emptyHold(): CheekRun["hold"] {
  return {
    on: false,
    at: [0, 0],
    drag: [0, 0],
    moved: false,
    t0: -Infinity,
    up: -Infinity,
    cancel: false,
    last: -Infinity,
  };
}

export class SoftPartsRig {
  readonly cheeks: CheekRun[];
  touchT = { down: -Infinity, up: -Infinity, cancel: false };

  constructor(parts: SoftPartDef[], midX: number, canvasSide = 1024) {
    this.cheeks = [];
    for (const raw of parts) {
      if (raw.kind !== "cheek") continue;
      const def = normalizePart(raw, canvasSide) as NormalizedCheek;
      const field = cheekField(def);
      const dir: [number, number] = [Math.sign(midX - def.center[0]) || 1, 0];
      this.cheeks.push({
        def,
        field,
        dir,
        x: [0, 0],
        u: [0, 0],
        shown: [0, 0, 0],
        press: 0,
        pv: 0,
        pressAt: [def.center[0], def.center[1]],
        cap: Infinity,
        caps: null,
        dentNorm: 1,
        hold: emptyHold(),
      });
    }
  }

  get held(): CheekRun | null {
    return this.cheeks.find((c) => c.hold.on) ?? null;
  }

  get still(): boolean {
    return this.cheeks.every(
      (c) => c.shown[0] === 0 && c.shown[1] === 0 && c.shown[2] === 0
    );
  }

  bindMeshCaps(
    meshes: { rest: Float32Array; tri: Uint16Array | Uint32Array; group: string }[]
  ): void {
    for (const R of this.cheeks) {
      let maxSlope = 0;
      const ways = new Float64Array(CAP_WAYS);
      for (const m of meshes) {
        if (R.def.avoid.includes(m.group)) continue;
        const count = m.rest.length / 2;
        const w = new Float32Array(count);
        for (let i = 0; i < count; i++) {
          w[i] = R.field.at(m.rest[2 * i], m.rest[2 * i + 1]);
        }
        maxSlope = Math.max(maxSlope, meshSlope(m.rest, m.tri, w));
        pullSlopes(m.rest, m.tri, w, ways);
      }
      R.cap = foldCap(maxSlope);
      R.caps = Float64Array.from(ways, foldCap);
    }
  }

  pickCheek(restX: number, restY: number): CheekRun | null {
    let best: CheekRun | null = null;
    let most = TAKE;
    for (const R of this.cheeks) {
      const w = R.field.at(restX, restY);
      if (w > most) {
        most = w;
        best = R;
      }
    }
    return best;
  }

  touchDown(
    R: CheekRun,
    at: [number, number],
    rest: [number, number],
    time: number,
    meshes?: { rest: Float32Array; tri: Uint16Array | Uint32Array; group: string }[]
  ): void {
    if (this.held) this.touchUp(time, true);
    R.hold = {
      on: true,
      at: [at[0], at[1]],
      drag: [0, 0],
      moved: false,
      t0: time,
      up: -Infinity,
      cancel: false,
      last: time,
    };
    R.pressAt = [rest[0], rest[1]];
    R.dentNorm = 1;
    if (meshes) {
      const rp = DENT_R * Math.min(R.def.radius[0], R.def.radius[1]);
      let bend = 0;
      for (const m of meshes) {
        if (R.def.avoid.includes(m.group)) continue;
        const count = m.rest.length / 2;
        const env = new Float32Array(count);
        for (let i = 0; i < count; i++) {
          env[i] = cheekEnv(R.def, m.rest[2 * i], m.rest[2 * i + 1]);
        }
        bend = Math.max(bend, dentNorm(m.rest, m.tri, env, R.pressAt, rp));
      }
      if (bend > 0) R.dentNorm = bend;
    }
    this.touchT = { down: time, up: -Infinity, cancel: false };
  }

  touchMove(dx: number, dy: number, time: number): void {
    const R = this.held;
    if (!R || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    R.hold.drag = [dx, dy];
    R.hold.last = time;
    if (!R.hold.moved && Math.hypot(dx, dy) > DRAG_SLOP) {
      R.hold.moved = true;
    }
  }

  touchUp(time: number, cancel = false): void {
    const R = this.held;
    if (!R) return;
    R.hold.on = false;
    R.hold.up = time;
    R.hold.cancel = cancel;
    this.touchT = { ...this.touchT, up: time, cancel };
  }

  step(dt: number, time: number, gain = 1): void {
    if (!(dt > 0)) return;
    for (const R of this.cheeks) {
      if (!(gain > 0)) {
        R.x = [0, 0];
        R.u = [0, 0];
        R.shown = [0, 0, 0];
        R.press = 0;
        R.pv = 0;
        R.hold = emptyHold();
        continue;
      }
      if (R.hold.on && time - R.hold.last > HOLD_LOST) {
        this.touchUp(time, true);
      }
      const h = R.hold;
      const held = h.on || (time - h.t0 < MIN_PRESS && h.up >= h.t0 && !h.cancel);
      const pressT = held && !h.moved ? 1 : 0;

      if (
        !held &&
        R.x[0] === 0 &&
        R.x[1] === 0 &&
        R.u[0] === 0 &&
        R.u[1] === 0 &&
        R.press === 0 &&
        R.pv === 0
      ) {
        R.shown = [0, 0, 0];
        continue;
      }

      const cap = h.on && h.moved ? capAlong(R, h.drag[0], h.drag[1]) : R.cap;
      const reach = Math.min(gain * R.def.reach, cap);
      const [dx, dy] =
        h.on && h.moved ? dragCap(h.drag[0], h.drag[1], R.dir, reach, R.def.inward) : [0, 0];
      const squishReach = Math.min(gain * R.def.reach, R.cap);
      const tx = dx + pressT * R.def.squish * squishReach * R.dir[0];
      const ty = dy + pressT * R.def.squish * squishReach * R.dir[1];

      const w = 2 * Math.PI * (held ? HOLD_HZ : R.def.hz);
      const z = held ? HOLD_DAMP : R.def.damp;
      const n = substeps(w, z, dt);
      const stepDt = dt / n;
      const w2 = w * w;
      const c = 2 * z * w;
      for (let s = 0; s < n; s++) {
        R.u[0] += (-w2 * (R.x[0] - tx) - c * R.u[0]) * stepDt;
        R.u[1] += (-w2 * (R.x[1] - ty) - c * R.u[1]) * stepDt;
        R.x[0] += R.u[0] * stepDt;
        R.x[1] += R.u[1] * stepDt;
      }

      const wp = 2 * Math.PI * (pressT ? PRESS_IN_HZ : R.def.hz * 1.3);
      const zp = pressT ? PRESS_IN_DAMP : R.def.damp;
      const m = substeps(wp, zp, dt);
      const hp = dt / m;
      for (let j = 0; j < m; j++) {
        R.pv += (-wp * wp * (R.press - pressT) - 2 * zp * wp * R.pv) * hp;
        R.press += R.pv * hp;
      }

      if (
        !held &&
        Math.abs(R.x[0]) < REST_PX &&
        Math.abs(R.x[1]) < REST_PX &&
        Math.abs(R.u[0]) < REST_PX_SPEED &&
        Math.abs(R.u[1]) < REST_PX_SPEED &&
        Math.abs(R.press) < 1e-5 &&
        Math.abs(R.pv) < 1e-4
      ) {
        R.x = [0, 0];
        R.u = [0, 0];
        R.press = 0;
        R.pv = 0;
      }

      // Clamp shown displacement & dent within non-folding bounds
      const finalCap = capAlong(R, R.x[0], R.x[1]);
      const L = Math.hypot(R.x[0], R.x[1]);
      const k = L > finalCap ? finalCap / L : 1;
      const sx = R.x[0] * k;
      const sy = R.x[1] * k;
      const room =
        Math.max(0, BEND_MAX - (finalCap < Infinity ? (FOLD_SHARE * L * k) / finalCap : 0)) /
        Math.max(1e-6, R.dentNorm);
      const most = Math.min(DENT_MAX, room);
      const sd =
        R.press === 0 ? 0 : clamp(R.press * R.def.press * gain, -most, most);
      R.shown = [sx, sy, sd];
    }
  }

  applyToMesh(
    rest: Float32Array,
    out: Float32Array,
    group: string,
    rollCos = 1,
    rollSin = 0
  ): void {
    const count = rest.length / 2;
    for (const R of this.cheeks) {
      if (R.def.avoid.includes(group)) continue;
      const [sx, sy, dent] = R.shown;
      if (sx === 0 && sy === 0 && dent === 0) continue;
      const [bx0, by0, bx1, by1] = R.field.box;
      const rp = DENT_R * Math.min(R.def.radius[0], R.def.radius[1]);
      const rp2 = rp * rp;
      const [px, py] = R.pressAt;
      for (let i = 0; i < count; i++) {
        const rx = rest[2 * i];
        const ry = rest[2 * i + 1];
        if (rx < bx0 || rx > bx1 || ry < by0 || ry > by1) continue;
        const w = R.field.at(rx, ry);
        if (w <= 1e-3 && dent === 0) continue;
        let ux = sx * w;
        let uy = sy * w;
        if (dent !== 0) {
          const env = cheekEnv(R.def, rx, ry);
          if (env > 1e-3) {
            const qx = rx - px;
            const qy = ry - py;
            const g = Math.exp(-(qx * qx + qy * qy) / rp2) * env * dent;
            ux -= g * qx;
            uy -= g * qy;
          }
        }
        if (ux === 0 && uy === 0) continue;
        out[2 * i] += ux * rollCos - uy * rollSin;
        out[2 * i + 1] += ux * rollSin + uy * rollCos;
      }
    }
  }
}
