export type AvatarFormat = "mana2d" | "live2d" | "png";

export type AvatarActionId = "nod" | "shake" | "tilt" | "hop" | "shy" | "away";

export type TouchPhase = "down" | "move" | "up" | "cancel";

export interface AvatarParams {
  angleX: number;
  angleY: number;
  angleZ: number;
  bodyX: number;
  bodyZ: number;
  eyeLOpen: number;
  eyeROpen: number;
  eyeBallX: number;
  eyeBallY: number;
  browLY: number;
  browRY: number;
  mouthOpen: number;
  vowel: number;
  smile: number;
  breath: number;
}

export const PARAM_RANGES: Readonly<Record<keyof AvatarParams, readonly [number, number]>> = {
  angleX: [-30, 30],
  angleY: [-30, 30],
  angleZ: [-30, 30],
  bodyX: [-10, 10],
  bodyZ: [-10, 10],
  eyeLOpen: [0, 1],
  eyeROpen: [0, 1],
  eyeBallX: [-1, 1],
  eyeBallY: [-1, 1],
  browLY: [-1, 1],
  browRY: [-1, 1],
  mouthOpen: [0, 1],
  vowel: [-1, 1],
  smile: [0, 1],
  breath: [0, 1],
};

export function defaultAvatarParams(): AvatarParams {
  return {
    angleX: 0,
    angleY: 0,
    angleZ: 0,
    bodyX: 0,
    bodyZ: 0,
    eyeLOpen: 1,
    eyeROpen: 1,
    eyeBallX: 0,
    eyeBallY: 0,
    browLY: 0,
    browRY: 0,
    mouthOpen: 0,
    vowel: 0,
    smile: 0,
    breath: 0,
  };
}

export function clampAvatarParams(p: AvatarParams): AvatarParams {
  for (const key of Object.keys(PARAM_RANGES) as (keyof AvatarParams)[]) {
    const [lo, hi] = PARAM_RANGES[key];
    const v = p[key];
    p[key] = Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : 0;
  }
  return p;
}

export interface PlaybackPose {
  params: AvatarParams;
  move: { x: number; y: number; s: number };
  expr: Record<string, number>;
  activePart?: string | null;
  timestamp: number;
}

export interface SoftCutDef {
  axis: "x" | "y";
  from: number;
  to: number;
}

export interface SoftPinDef {
  line: [number, number][];
  near: number;
  far: number;
}

export interface SoftMaskDef {
  origin: [number, number];
  step: number;
  size: [number, number];
  data: string;
}

export interface SharedSoftDef {
  cuts?: SoftCutDef[];
  pins?: SoftPinDef[];
  mask?: SoftMaskDef;
  avoid?: string[];
}

export interface CheekPartDef extends SharedSoftDef {
  kind: "cheek";
  id: string;
  center: [number, number];
  radius: [number, number];
  core?: number;
  hz?: number;
  damp?: number;
  reach?: number;
  inward?: number;
  press?: number;
  squish?: number;
}

export interface EarPartDef extends SharedSoftDef {
  kind: "ear";
  id: string;
  spine: [number, number][];
  width: [number, number];
  feather?: number;
  bend?: number;
  hz?: number;
  damp?: number;
  drive?: number;
  max_angle?: number;
}

export type SoftPartDef = CheekPartDef | EarPartDef;

export interface PuppetLayerDef {
  id: string;
  group: "body" | "head" | "hair" | "face" | "eyes" | "mouth" | "brows" | "expr";
  src?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z?: number;
  expression?: string;
}

export interface PuppetExpressionDef {
  id: string;
  label: string;
}

export interface ManaPuppetModelDef {
  version: 1;
  name: string;
  canvas: [number, number];
  layers: PuppetLayerDef[];
  anchors: {
    head: { cx: number; cy: number };
    eyes?: [number, number, number, number][];
    face?: [number, number, number, number];
  };
  expressions?: PuppetExpressionDef[];
  rig?: {
    lattice?: number;
    parts?: SoftPartDef[];
  };
}

export interface TouchReactionEvent {
  kind: "tap" | "poke" | "many" | "hold" | "drag";
  count: number;
  partId: string | null;
  expression: string | null;
}

export interface TouchReactionConfig {
  expression: string;
  weight: number;
  tap: number;
  expressions?: readonly string[];
  poke?: { expression: string; from?: number };
  many?: { expression: string; from?: number };
  hold?: { expression: string; after?: number };
  gap?: number;
}

export interface ManaAvatarBackend {
  setGameMode?(active: boolean): void;
  readonly format: AvatarFormat;
  mount(container: HTMLElement): void;
  load(source: string | ManaPuppetModelDef): Promise<void>;
  setParams(partial: Partial<AvatarParams>): void;
  setExpression(id: string | null, weight?: number): void;
  act(action: AvatarActionId, strength?: number): void;
  touch(phase: TouchPhase, x: number, y: number): boolean;
  poke(x: number, y: number, strength?: number): number;
  canvasToModel(cssX: number, cssY: number): [number, number];
  setTouchReaction?(config: TouchReactionConfig | null): void;
  onTouchReaction?(cb: (event: TouchReactionEvent) => void): () => void;
  getPose(): PlaybackPose;
  renderPose(pose: PlaybackPose, dt?: number): void;
  dispose(): void;
}
