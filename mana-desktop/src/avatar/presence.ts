import {
  clampAvatarParams,
  defaultAvatarParams,
  type ManaAvatarBackend,
} from "./types";
import type { AvatarStateName } from "../types/mana";
import type { LipSyncSample } from "../voice/lipSync";

export function face(state: AvatarStateName, lip: Partial<LipSyncSample>) {
  const p = defaultAvatarParams();
  const shape = lip.viseme ?? "neutral";
  p.mouthOpen =
    lip.open ?? (shape === "neutral" ? 0 : shape === "aa" ? 1 : 0.55);
  p.vowel = lip.form ?? (shape === "ee" ? 1 : shape === "oo" ? -1 : 0);
  p.smile = state === "excited" || state === "done" ? 0.8 : 0;
  p.browLY = p.browRY =
    state === "angry" ? -0.9 : state === "sad" ? 0.5 : p.smile * 0.5;
  if (state === "disgusted") p.browLY = -0.7;
  clampAvatarParams(p);
  const { mouthOpen, vowel, smile, browLY, browRY } = p;
  return { mouthOpen, vowel, smile, browLY, browRY };
}

export function touchZone(x: number, y: number) {
  if (x >= 0.31 && x <= 0.69 && y >= 0.1 && y < 0.3) return "headpat";
  if (x >= 0.28 && x <= 0.72 && y >= 0.3 && y <= 0.56) return "poke";
  return null;
}

type Zone = ReturnType<typeof touchZone>;
export type Sample = [number, number, boolean | null] | null;
const unit = (n: number) =>
  Number.isFinite(n) ? Math.max(-1, Math.min(1, n)) : 0;

export class Motion {
  private p = defaultAvatarParams();
  private sway = 0;
  private zone: Zone = null;
  private age = 0;

  react(zone: Zone) {
    this.zone = zone;
    this.age = 0;
  }

  step(x: number, y: number, music: boolean, dt: number, time: number) {
    const p = this.p;
    const seconds = Math.min(0.1, Math.max(0, Number.isFinite(dt) ? dt : 0));
    const follow = (v: number, target: number, rate: number) =>
      v + (target - v) * (1 - Math.exp(-rate * seconds));
    p.eyeBallX = follow(p.eyeBallX, unit(x), 22);
    p.eyeBallY = follow(p.eyeBallY, unit(y), 22);
    p.angleX = follow(p.angleX, p.eyeBallX * 18, 8);
    p.angleY = follow(p.angleY, p.eyeBallY * 12, 8);
    p.bodyX = follow(p.bodyX, p.angleX / 4, 4);
    p.angleZ = follow(p.angleZ, p.bodyX * 0.65, 3);
    this.sway = follow(this.sway, music ? 1 : 0, 6);
    const beat = this.sway * Math.sin(time * 5);
    this.age += seconds;
    const pulse = Math.sin(Math.PI * Math.min(1, this.age / 0.65)) ** 2;
    const pat = this.zone === "headpat" ? pulse : 0;
    const poke = this.zone === "poke" ? pulse : 0;
    return {
      eyeBallX: p.eyeBallX,
      eyeBallY: p.eyeBallY,
      angleX: p.angleX,
      angleY: p.angleY - pat * 9 + poke * 5,
      angleZ: p.angleZ + beat * 3 - poke * 7,
      bodyX: p.bodyX + beat * 2,
      bodyZ: beat * 4,
    };
  }
}

// Single outstanding IPC call. A null sample suspends rendering and slows visibility probes.
export function startPresence(
  backend: ManaAvatarBackend,
  sample: (meter: boolean) => Promise<Sample>,
  state: () => AvatarStateName,
  lip: () => Partial<LipSyncSample>,
  cancelTouch: () => void = () => {},
  idleCue?: () => { tilt: number; smile: number },
  onSuspension?: (value: boolean) => void,
) {
  let motion = new Motion();
  let suspended = false,
    active = false,
    busy = false,
    stopped = false,
    music = false;
  let previous = performance.now(),
    next = 0,
    nextMeter = 0,
    generation = 0;
  let x = 0,
    y = 0;
  // A game event and subsequent null probes describe the same suspension.
  // Keep explicit hide and disposal cleanup unconditional.
  function suspend() {
    // A recovery probe can still be outstanding when gaming resumes.
    // Invalidate its result without cancelling interactions started while paused.
    if (suspended) generation++;
    else reset();
  }
  function reset() {
    if (!suspended && !stopped) onSuspension?.(true);
    suspended = true;
    generation++;
    active = music = false;
    motion = new Motion();
    nextMeter = next = 0;
    backend.touch("cancel", 0, 0);
    cancelTouch();
    backend.setParams({
      ...motion.step(0, 0, false, 0, 0),
      ...face(state(), lip()),
    });
  }
  function tick() {
    if (document.hidden || stopped) return;
    const now = performance.now();
    const dt = (now - previous) / 1000;
    previous = now;
    if (!busy && now >= next) {
      busy = true;
      const token = generation;
      const meter = now >= nextMeter;
      void sample(meter)
        .catch(() => null)
        .then((result) => {
          busy = false;
          if (token !== generation || stopped) return;
          if (!result) {
            if (!suspended) reset();
            next = performance.now() + 750;
            return;
          }
          if (suspended) onSuspension?.(false);
          suspended = false;
          active = true;
          [x, y] = result;
          if (result[2] !== null) music = result[2];
          next = now + 75;
          if (meter) nextMeter = now + 220;
        });
    }
    if (!active) return;
    const emotion = state();
    const expression = face(emotion, lip());
    const idle = emotion === "idle" && expression.mouthOpen === 0;
    const pose = motion.step(x, y, music && idle, dt, now / 1000);
    const cue = idle && idleCue?.();
    if (cue) {
      pose.angleZ += cue.tilt;
      expression.smile += cue.smile;
    }
    backend.setParams({ ...expression, ...pose });
  }
  const timer = window.setInterval(tick, 33);
  document.addEventListener("visibilitychange", reset);
  return {
    reset,
    suspend,
    react(zone: Zone) {
      motion.react(zone);
    },
    stop() {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", reset);
      reset();
    },
  };
}

export function frameDue(game: boolean, elapsedMs: number) {
  return !game || elapsedMs >= 1000 / 30 - 0.1;
}

// The model must use the application ticker exclusively, including motion updates.
export function gameController<T>(ticker: { maxFPS: number }, model: { physics?: T }) {
  const normal = ticker.maxFPS;
  let saved: T | undefined;
  let active = false;
  return (game: boolean) => {
    if (game === active) return;
    active = game;
    ticker.maxFPS = game ? 30 : normal;
    if (game) saved = model.physics;
    model.physics = game ? undefined : saved;
  };
}
