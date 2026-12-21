import { it, expect, vi } from "vitest";
import { cancelDrag } from "../companion/CompanionApp";
import { Live2DAvatarBackend } from "../avatar/live2dAdapter";

const { destroy, from } = vi.hoisted(() => ({ destroy: vi.fn(), from: vi.fn() }));
vi.mock("pixi.js", () => ({
  Ticker: {},
  Application: class {
    view = document.createElement("canvas");
    ticker = { add: vi.fn(), maxFPS: 0 };
    children: { destroy: () => void }[] = [];
    stage = { addChild: (child: { destroy: () => void }) => this.children.push(child) };
    destroy(remove: boolean, options?: { children: boolean }) {
      destroy(remove, options);
      if (options?.children) this.children.forEach((child) => child.destroy());
    }
  },
}));
vi.mock("pixi-live2d-display-lipsyncpatch/cubism4", () => ({
  Live2DModel: {
    registerTicker: vi.fn(),
    from,
  },
}));

it.each(["lost capture", "hidden"])("cancels held drag exactly once on %s", (reason) => {
  const held = { current: 7 as number | null };
  const backend = { touch: vi.fn() };
  cancelDrag(held, backend, 4);
  expect(held.current).toBe(7);
  cancelDrag(held, backend, reason === "hidden" ? undefined : 7);
  cancelDrag(held, backend);
  expect(held.current).toBeNull();
  expect(backend.touch).toHaveBeenCalledExactlyOnceWith("cancel", 0, 0);
});

it("destroys Pixi immediately on a rejected Live2D load and only once", async () => {
  destroy.mockClear();
  from.mockRejectedValueOnce(new Error("model rejected"));
  window.Live2DCubismCore = {};
  try {
    const backend = new Live2DAvatarBackend("core.js");
    backend.mount(document.createElement("div"));
    await expect(backend.load("missing.json")).rejects.toThrow("model rejected");
    expect(destroy).toHaveBeenCalledWith(true, { children: true });
    backend.dispose();
    expect(destroy).toHaveBeenCalledTimes(1);
  } finally {
    delete window.Live2DCubismCore;
  }
});

it("disposes the mounted Cubism child exactly once on teardown", async () => {
  const model = { width: 100, height: 100, scale: { set: vi.fn() }, internalModel: { on: vi.fn() }, destroy: vi.fn() };
  from.mockResolvedValueOnce(model);
  window.Live2DCubismCore = {};
  try {
    const backend = new Live2DAvatarBackend("core.js");
    backend.mount(document.createElement("div"));
    await backend.load("avatar.json");
    backend.dispose();
    backend.dispose();
    expect(model.destroy).toHaveBeenCalledTimes(1);
  } finally {
    delete window.Live2DCubismCore;
  }
});
