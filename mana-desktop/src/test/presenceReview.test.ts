import { afterEach, expect, it, vi } from "vitest";
import { watchGaming } from "../companion/watchGaming";
import { ManaPuppet2DBackend } from "../avatar/puppet2d";
import { PngTuberAvatarBackend } from "../avatar/pngAdapter";
import { startPresence } from "../avatar/presence";
import { AvatarStateArbiter } from "../companion/avatarState";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("retains positive gaming through a timeout and failed retry until confirmed inactive", async () => {
  vi.useFakeTimers();
  const lookup = vi
    .fn<(signal: AbortSignal) => Promise<boolean>>()
    .mockResolvedValueOnce(true)
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(false);
  const publish = vi.fn();
  const stop = watchGaming(lookup, publish);
  await vi.advanceTimersByTimeAsync(7500);
  expect(lookup.mock.calls[1][0].aborted).toBe(true);
  expect(lookup).toHaveBeenCalledTimes(3);
  expect(publish.mock.calls).toEqual([[true]]);
  await vi.advanceTimersByTimeAsync(4999);
  expect(lookup).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(publish.mock.calls).toEqual([[true], [false]]);
  stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("aborts a pending game lookup on cleanup and discards late answers", async () => {
  vi.useFakeTimers();
  let finish!: (answer: boolean) => void;
  const lookup = vi.fn(
    (_signal: AbortSignal) =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const publish = vi.fn();
  const stop = watchGaming(lookup, publish);
  stop();
  finish(true);
  await vi.advanceTimersByTimeAsync(10000);
  expect(lookup.mock.calls[0][0].aborted).toBe(true);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(publish).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("suspension cancels held cheeks, clears touch emotion and preserves current speech", async () => {
  vi.useFakeTimers();
  const backend = new PngTuberAvatarBackend();
  const arbiter = new AvatarStateArbiter();
  const run = startPresence(
    backend,
    async () => null,
    () => arbiter.resolve(),
    () => ({ open: 0.45, form: -0.4 }),
    () => arbiter.cancelTouch(),
  );
  try {
    expect(backend.touch("down", 150, 125)).toBe(true);
    arbiter.pulseTouchReaction("excited");
    backend.setParams({ smile: 1, angleX: 15 });
    arbiter.setSpeech("angry");
    await vi.advanceTimersByTimeAsync(40);
    expect(backend.touch("move", 150, 125)).toBe(false);
    expect(backend.getPose().params).toMatchObject({
      smile: 0,
      angleX: 0,
      browLY: -0.9,
      mouthOpen: 0.45,
      vowel: -0.4,
    });
    arbiter.setSpeech("idle");
    expect(arbiter.resolve()).toBe("idle");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(backend.getPose().params.browLY).toBe(0);
  } finally {
    run.stop();
  }
});

it("a late puppet fetch and repeated disposal cannot erase a successor canvas", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const host = document.createElement("div");
  const old = new ManaPuppet2DBackend();
  expect(() => old.mount(host)).toThrow(/WebGL2/);
  let finish!: (response: Response) => void;
  vi.stubGlobal(
    "fetch",
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  const loading = old.load("puppet.json");
  const successor = document.createElement("canvas");
  host.appendChild(successor);
  old.dispose();
  expect([...host.children]).toEqual([successor]);
  const json = vi.fn();
  finish({ ok: true, json } as unknown as Response);
  await loading;
  old.dispose();
  expect(json).not.toHaveBeenCalled();
  expect([...host.children]).toEqual([successor]);
});
