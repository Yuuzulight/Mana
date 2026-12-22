import { afterEach, describe, expect, it, vi } from "vitest";
import {
  face,
  frameDue,
  gameController,
  Motion,
  startPresence,
  touchZone,
  type Sample,
} from "../avatar/presence";
import { PngTuberAvatarBackend } from "../avatar/pngAdapter";
import { AvatarStateArbiter } from "../companion/avatarState";

describe("shared facial controls", () => {
  it("keeps measured lip values ahead of named shapes", () => {
    expect(
      face("excited", { viseme: "oo", open: 0.3, form: 0.2 }),
    ).toMatchObject({
      smile: 0.8,
      mouthOpen: 0.3,
      vowel: 0.2,
    });
    expect(face("idle", { viseme: "ee" }).vowel).toBe(1);
    expect(face("idle", { viseme: "oo" }).vowel).toBe(-1);
    expect(face("idle", { viseme: "aa" }).mouthOpen).toBe(1);
  });
  it("bounds bad samples and clears emotion", () => {
    expect(face("angry", { open: 3, form: -4 })).toMatchObject({
      mouthOpen: 1,
      vowel: -1,
      browLY: -0.9,
    });
    expect(face("idle", { open: NaN, form: Infinity })).toEqual({
      smile: 0,
      mouthOpen: 0,
      vowel: 0,
      browLY: 0,
      browRY: 0,
    });
  });
});

describe("motion", () => {
  it("eyes lead head and body, clamped off screen", () => {
    const m = new Motion();
    const p = m.step(100, -100, false, 0.03, 1);
    expect(p.eyeBallX).toBeGreaterThan(p.angleX / 18);
    expect(p.angleX / 18).toBeGreaterThan(p.bodyX / 4.5);
    expect(p.eyeBallY).toBeLessThan(0);
    for (let i = 0; i < 80; i++) m.step(500, -500, false, 1, 1);
    const end = m.step(NaN, Infinity, false, NaN, 1);
    expect(end.eyeBallX).toBeCloseTo(1);
    expect(end.angleY).toBeCloseTo(-12);
    expect(end.bodyX).toBeCloseTo(4.5);
  });
  it("preserves drag margins and routes the shared boundary once", () => {
    expect(touchZone(0.5, 0.2)).toBe("headpat");
    expect(touchZone(0.5, 0.3)).toBe("poke");
    expect(touchZone(0.9, 0.2)).toBeNull();
    expect(touchZone(0.5, 0.8)).toBeNull();
  });
  it("releases a pat and cancels a poke without clearing speech", () => {
    const m = new Motion();
    m.react("headpat");
    expect(m.step(0, 0, false, 0.1, 1).angleY).toBeLessThan(0);
    for (let i = 0; i < 7; i++) m.step(0, 0, false, 0.1, 1);
    expect(m.step(0, 0, false, 0.1, 1).angleY).toBeCloseTo(0);
    m.react("poke");
    expect(m.step(0, 0, false, 0.1, 1).angleZ).toBeLessThan(0);
    m.react(null);
    expect(m.step(0, 0, false, 0.1, 1).angleZ).toBe(0);
    const a = new AvatarStateArbiter();
    a.setSpeech("talking");
    a.pulseTouchReaction("angry");
    a.cancelTouch();
    expect(a.resolve()).toBe("talking");
    a.setSpeech("idle");
    expect(a.resolve()).toBe("idle");
  });
});

describe("presence lifecycle", () => {
  afterEach(() => vi.useRealTimers());
  it("resets sway on game throttle and backs off sampling", async () => {
    vi.useFakeTimers();
    const backend = new PngTuberAvatarBackend();
    const sample = vi
      .fn<() => Promise<Sample>>()
      .mockResolvedValueOnce([1, 1, true])
      .mockResolvedValue(null);
    const run = startPresence(
      backend,
      sample,
      () => "idle",
      () => ({}),
    );
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(backend.getPose().params.bodyZ).not.toBe(0);
      await vi.advanceTimersByTimeAsync(450);
      expect(sample).toHaveBeenCalledTimes(2);
      expect(backend.getPose().params).toMatchObject({ bodyZ: 0, angleX: 0 });
    } finally {
      run.stop();
    }
  });
  it("suppresses sway while speaking and resumes when idle", async () => {
    vi.useFakeTimers();
    const backend = new PngTuberAvatarBackend();
    let speaking = true;
    const run = startPresence(
      backend,
      async () => [0, 0, true],
      () => (speaking ? "talking" : "idle"),
      () => ({ open: speaking ? 0.6 : 0 }),
    );
    try {
      await vi.advanceTimersByTimeAsync(200);
      expect(backend.getPose().params).toMatchObject({
        bodyZ: 0,
        mouthOpen: 0.6,
      });
      speaking = false;
      await vi.advanceTimersByTimeAsync(200);
      expect(backend.getPose().params.bodyZ).not.toBe(0);
      document.dispatchEvent(new Event("visibilitychange"));
      expect(backend.getPose().params.bodyZ).toBe(0);
    } finally {
      run.stop();
    }
  });
  it("does not overlap requests or apply a late sample after disposal", async () => {
    vi.useFakeTimers();
    const backend = new PngTuberAvatarBackend();
    let finish!: (value: Sample) => void;
    const sample = vi.fn(
      () =>
        new Promise<Sample>((resolve) => {
          finish = resolve;
        }),
    );
    const run = startPresence(
      backend,
      sample,
      () => "idle",
      () => ({}),
    );
    await vi.advanceTimersByTimeAsync(500);
    run.stop();
    const spy = vi.spyOn(backend, "setParams");
    finish([1, 1, true]);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(sample).toHaveBeenCalledTimes(1);
    expect(spy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});


it.each([60, 90, 120, 144, 240])("caps a %i Hz animation loop and releases it", (hz) => {
  let last = 0;
  let frames = 0;
  for (let i = 1; i <= hz; i++) {
    const now = i * 1000 / hz;
    if (frameDue(true, now - last)) {
      frames++;
      last = now;
    }
  }
  expect(frames).toBeLessThanOrEqual(30);
  expect(frames).toBeGreaterThanOrEqual(25);
  expect(frameDue(false, 1)).toBe(true);
});

it("pauses Live2D physics and preserves the original ticker across repeated events", () => {
  const ticker = { maxFPS: 0 };
  const physics = { enabled: true };
  const model = { physics };
  const change = gameController(ticker, model);
  for (let i = 0; i < 2; i++) {
    change(true);
    change(true);
    expect(ticker.maxFPS).toBe(30);
    expect(model.physics).toBeUndefined();
    change(false);
    expect(ticker.maxFPS).toBe(0);
    expect(model.physics).toBe(physics);
  }
});
