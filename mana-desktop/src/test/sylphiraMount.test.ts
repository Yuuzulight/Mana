import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { mountSylphira } from "../avatar/sylphiraMount";
import type { InstalledAvatarInfo } from "../types/mana";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../api/tauriBridge", () => ({ isTauriRuntime: () => true }));

const avatar: InstalledAvatarInfo = {
  slug: "test-avatar",
  format: "vrm",
  model3RelativePath: "test-avatar/model.vrm",
  model3Url: "mana-avatar://localhost/avatars/test-avatar/model.vrm",
  hasPreset: false,
};

function packet(id: bigint, pixels: number[] = [], delay = 0xffffffff) {
  const buffer = new ArrayBuffer(20 + pixels.length);
  const header = new DataView(buffer);
  header.setBigUint64(0, id, true);
  header.setUint32(8, delay, true);
  header.setUint32(12, pixels.length ? 1 : 0, true);
  header.setUint32(16, pixels.length ? 1 : 0, true);
  new Uint8Array(buffer, 20).set(pixels);
  return buffer;
}

describe("Sylphira canvas consumer", () => {
  const putImageData = vi.fn();
  const native = vi.mocked(invoke);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      createImageData: (width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),
      }),
      putImageData,
    } as unknown as CanvasRenderingContext2D);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    native.mockReset();
    putImageData.mockReset();
  });

  it("presents premultiplied frames, sends coalesced pose inputs and idles without a deadline", async () => {
    native.mockImplementation(async (name) => {
      if (name === "open_sylphira_avatar") return packet(7n, [15, 40, 100, 128]) as never;
      if (name === "update_sylphira_avatar") return packet(7n) as never;
      return undefined as never;
    });
    const host = document.createElement("div");
    const failed = vi.fn();
    const mounted = await mountSylphira(host, avatar, "waist", failed);

    expect(host.querySelector("canvas")).toBeTruthy();
    expect(native).toHaveBeenCalledWith("open_sylphira_avatar", {
      slug: "test-avatar", width: 310, height: 420, framing: "waist",
    });
    expect([...putImageData.mock.calls[0][0].data]).toEqual([199, 80, 30, 128]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(native).toHaveBeenCalledTimes(1);

    mounted?.setInput({ open: 0.3, form: 0.15 });
    mounted?.setInput({ open: 0.8, state: "talking" });
    await vi.advanceTimersByTimeAsync(55);
    expect(native).toHaveBeenCalledWith("update_sylphira_avatar", {
      sessionId: "7", state: "talking", open: 0.8, form: 0.15,
    });
    expect(putImageData).toHaveBeenCalledTimes(1);
    expect(failed).not.toHaveBeenCalled();
    mounted?.destroy();
    expect(host.querySelector("canvas")).toBeNull();
    expect(native).toHaveBeenLastCalledWith("close_sylphira_avatar", { sessionId: "7" });
  });

  it("stops a failed session and surfaces the error for a static fallback", async () => {
    native.mockImplementation(async (name) => {
      if (name === "open_sylphira_avatar") return packet(8n, [1, 2, 3, 255], 50) as never;
      if (name === "update_sylphira_avatar") throw "Sylphira stopped responding.";
      return undefined as never;
    });
    const host = document.createElement("div");
    const failed = vi.fn();
    await mountSylphira(host, avatar, "full", failed);
    await vi.advanceTimersByTimeAsync(51);

    expect(host.querySelector("canvas")).toBeNull();
    expect(failed).toHaveBeenCalledWith("Sylphira stopped responding.");
    expect(native).toHaveBeenLastCalledWith("close_sylphira_avatar", { sessionId: "8" });
  });
});
