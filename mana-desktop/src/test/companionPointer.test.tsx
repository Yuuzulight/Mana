import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import CompanionApp from "../companion/CompanionApp";

const mocks = vi.hoisted(() => ({
  events: new Map<string, (event: { payload: unknown }) => void>(),
  pack: vi.fn(),
  drag: vi.fn(),
  poke: vi.fn(),
  touch: vi.fn(() => false),
  mounted: vi.fn(),
}));
vi.mock("../contentPacks", () => ({
  usePacks: () => ({ active: { id: "winter", revision: "1" } }),
  usePackReaction: () => ({ current: null }),
  reactToPack: mocks.pack,
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ startDragging: mocks.drag }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (cmd: string) => cmd === "companion_region_snapshot" ? { version: 4, compact: true } : [0, 0, false] }));
vi.mock("@tauri-apps/api/event", () => ({
  emit: async () => {},
  listen: async (name: string, callback: (event: { payload: unknown }) => void) => {
    mocks.events.set(name, callback);
    return () => mocks.events.delete(name);
  },
}));
vi.mock("../api/tauriBridge", () => ({
  isTauriRuntime: () => true,
  getSettings: async () => null,
  getLive2DStatus: async () => null,
}));
vi.mock("../avatar", () => ({
  defaultManaPuppetDef: () => ({}),
  createAvatarBackend: () => ({
    mount: mocks.mounted,
    load: async () => {},
    dispose: vi.fn(),
    setParams: vi.fn(),
    touch: mocks.touch,
    poke: mocks.poke,
    canvasToModel: (x: number, y: number) => [x, y],
  }),
}));

it("routes native drags, pokes and pack clicks exclusively in compact mode", async () => {
  const { container, unmount } = render(<CompanionApp />);
  const root = container.firstElementChild as HTMLElement;
  await waitFor(() =>
    expect(root.querySelector(".w-full")?.className).toContain("w-full"),
  );
  vi.spyOn(root, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 300, 400),
  );
  expect(root.style.transform).toBe("scale(0.66)");
  Object.defineProperties(root, { offsetWidth: { value: 450 }, offsetHeight: { value: 600 } });
  function down(x: number) {
    fireEvent(
      root,
      new MouseEvent("pointerdown", {
        bubbles: true,
        button: 0,
        clientX: x,
        clientY: 170,
      }),
    );
  }
  down(12);
  expect(mocks.drag).toHaveBeenCalledTimes(1);
  expect(mocks.poke).not.toHaveBeenCalled();
  expect(mocks.pack).not.toHaveBeenCalled();
  down(150);
  expect(mocks.poke).toHaveBeenCalledWith(225, 255, 1);
  expect(mocks.drag).toHaveBeenCalledTimes(1);
  expect(mocks.pack).not.toHaveBeenCalled();
  const end = (type: string, x = 150) => fireEvent(root, new MouseEvent(type, {
    bubbles: true, clientX: x, clientY: 170,
  }));
  end("pointerup");
  end("lostpointercapture");
  expect(mocks.pack).toHaveBeenCalledTimes(1);
  expect(mocks.poke).toHaveBeenCalledTimes(1);
  down(150);
  end("pointercancel");
  end("pointerup");
  down(150);
  end("pointermove", 195);
  end("pointerup");
  expect(mocks.pack).toHaveBeenCalledTimes(1);
  expect(mocks.drag).toHaveBeenCalledTimes(1);
  mocks.touch.mockReturnValueOnce(true);
  down(150);
  end("pointerup");
  expect(mocks.pack).toHaveBeenCalledTimes(2);
  expect(mocks.poke).toHaveBeenCalledTimes(3);
  expect(mocks.touch).toHaveBeenLastCalledWith("up", 225, 255);
  down(150);
  act(() => mocks.events.get("presence-region")!({ payload: { version: 3, compact: false } }));
  end("pointerup");
  expect(mocks.pack).toHaveBeenCalledTimes(3);
  down(150);
  act(() => mocks.events.get("presence-region")!({ payload: { version: 5, compact: false } }));
  end("pointerup");
  expect(mocks.pack).toHaveBeenCalledTimes(3);
  unmount();
});
