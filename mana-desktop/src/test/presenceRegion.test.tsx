import { act, fireEvent, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import CompanionApp from "../companion/CompanionApp";

const action = vi.hoisted(() => vi.fn());
const touch = vi.hoisted(() => vi.fn((_phase: string) => true));
vi.mock("../contentPacks", async (original) => ({
  ...await original<typeof import("../contentPacks")>(),
  usePacks: () => ({ active: {
    id: "winter", revision: "1",
    manifest: { actions: ["nod", "hop"], voice: "reaction.wav" },
  } }),
}));
const gameMode = vi.hoisted(() => vi.fn());
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const events = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({
  emit: async () => {},
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    events.set(name, handler);
    return () => events.delete(name);
  },
}));
vi.mock("../api/tauriBridge", () => ({
  isTauriRuntime: () => true,
  getSettings: async () => ({ companionAutoPass: true }),
  getLive2DStatus: async () => null,
}));
vi.mock("../avatar", () => ({
  defaultManaPuppetDef: () => ({}),
  createAvatarBackend: () => ({ setGameMode: gameMode, touch, act: action, canvasToModel: (x: number, y: number) => [x, y], setParams: vi.fn(), mount: vi.fn(), load: vi.fn(), dispose: vi.fn() }),
}));

function game(payload: boolean) {
  act(() => events.get("presence-game")!({ payload }));
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

function confirm(version: number, compact: boolean) {
  act(() => events.get("presence-region")!({ payload: { version, compact } }));
}

it("subscribes before recovering a missed compact startup event and hides until recovery", async () => {
  events.clear();
  invoke.mockImplementationOnce(async () => {
    expect(events.has("presence-region")).toBe(true);
    return { version: 5, compact: true };
  });
  const { container } = render(<CompanionApp />);
  const root = container.firstElementChild as HTMLElement;
  expect(root.style.visibility).toBe("hidden");
  await act(async () => {});
  expect(invoke).toHaveBeenCalledWith("companion_region_snapshot");
  expect(root.style.visibility).toBe("");
  expect(root.style.transform).toBe("scale(0.66)");
});

it("keeps compact artwork when removal fails until native success", async () => {
  invoke.mockResolvedValueOnce({ version: 7, compact: true });
  const { container } = render(<CompanionApp />);
  const root = container.firstElementChild as HTMLElement;
  await act(async () => {});
  act(() => events.get("settings-updated")!({ payload: { companionAutoPass: false } }));
  expect(root.style.transform).toBe("scale(0.66)");
  confirm(8, false);
  expect(root.style.transform).toBe("");
});

it("ignores a late snapshot and stale removal confirmations after re-enabling compact mode", async () => {
  let resolve!: (value: unknown) => void;
  invoke.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  const { container } = render(<CompanionApp />);
  const root = container.firstElementChild as HTMLElement;
  await act(async () => {});
  confirm(10, true);
  await act(async () => resolve({ version: 8, compact: false }));
  expect(root.style.transform).toBe("scale(0.66)");
  confirm(9, false);
  confirm(10, false);
  expect(root.style.transform).toBe("scale(0.66)");
  confirm(11, false);
  expect(root.style.transform).toBe("");
});

it("suspends meter IPC during native foreground gaming and resumes with a fresh peak", async () => {
  vi.useFakeTimers();
  try {
    invoke.mockReset().mockResolvedValueOnce({ version: 3, compact: true })
      .mockResolvedValue([0, 0, true]);
    const view = render(<CompanionApp />);
    await act(async () => {});
    await advance(66);
    expect(invoke).toHaveBeenCalledWith("sample_presence", { meter: true });
    game(true);
    expect(gameMode).toHaveBeenLastCalledWith(true);
    invoke.mockClear();
    await advance(1800);
    expect(invoke).not.toHaveBeenCalled();
    game(false);
    await advance(850);
    expect(invoke).toHaveBeenCalledWith("sample_presence", { meter: true });
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a new voice and both pack actions alive across suspended probes and stale recovery", async () => {
  vi.useFakeTimers();
  const play = vi.fn(async () => {});
  const pause = vi.fn();
  vi.stubGlobal("Audio", class { play = play; pause = pause; });
  vi.stubGlobal("URL", { createObjectURL: () => "blob:voice", revokeObjectURL: vi.fn() });
  invoke.mockReset().mockImplementation(async (cmd: string) => {
    if (cmd === "companion_region_snapshot") return { version: 1, compact: false };
    if (cmd === "pack_audio") return new ArrayBuffer(46);
    return [0, 0, true];
  });
  const view = render(<CompanionApp />);
  try {
    await act(async () => {});
    await advance(66);
    game(true);
    invoke.mockClear();
    touch.mockClear();
    const root = view.container.firstElementChild as HTMLElement;
    vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 400));
    const pointer = (type: string) => fireEvent(root, new MouseEvent(type, {
      bubbles: true, button: 0, clientX: 150, clientY: 170,
    }));
    pointer("pointerdown");
    await advance(800);
    pointer("pointerup");
    await advance(1700);
    expect(touch.mock.calls.map(call => call[0])).toEqual(["down", "up"]);
    expect(action.mock.calls).toEqual([["nod"], ["hop"]]);
    expect(play).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
    expect(invoke.mock.calls.map(call => call[0])).toEqual(["pack_audio"]);
    // A rapid return to gaming must invalidate the first recovery peak.
    let resolvePeak!: (sample: [number, number, boolean]) => void;
    invoke.mockImplementationOnce(() => new Promise(resolve => { resolvePeak = resolve; }));
    game(false);
    await advance(850);
    expect(invoke).toHaveBeenLastCalledWith("sample_presence", { meter: true });
    game(true);
    expect(pause).not.toHaveBeenCalled();
    pointer("pointerdown");
    pointer("pointerup");
    await advance(10);
    expect(pause).toHaveBeenCalledTimes(1); // Replaced the first voice.
    expect(play).toHaveBeenCalledTimes(2);
    pause.mockClear();
    invoke.mockClear();
    resolvePeak([0, 0, true]);
    await advance(1700);
    expect(pause).not.toHaveBeenCalled();
    expect(action.mock.calls).toEqual([["nod"], ["hop"], ["nod"], ["hop"]]);
    expect(invoke).not.toHaveBeenCalled();

    game(false);
    await advance(850);
    expect(gameMode).toHaveBeenLastCalledWith(false);
    expect(invoke).toHaveBeenCalledWith("sample_presence", { meter: true });
    expect(pause).not.toHaveBeenCalled();
    game(true);
    expect(pause).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("switches to rings only without routing HUD presses to pet gestures or meter IPC", async () => {
  vi.useFakeTimers();
  invoke.mockReset().mockResolvedValueOnce({ version: 1, compact: false }).mockResolvedValue([0, 0, false]);
  const view = render(<CompanionApp />);
  try {
    await act(async () => {});
    await advance(66);
    act(() => events.get("settings-updated")!({ payload: { ringsOnly: true, showAvatar: true } }));
    touch.mockClear();
    invoke.mockClear();
    const button = view.getByRole("button", { name: "Context and memory details" });
    fireEvent.pointerDown(button);
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    await advance(1200);
    expect(invoke).not.toHaveBeenCalled();
    expect(touch).not.toHaveBeenCalled();
    game(true);
    expect(button).toHaveTextContent("Paused");
    game(false);
    act(() => events.get("settings-updated")!({ payload: { showAvatar: true } }));
    await advance(66);
    expect(invoke).toHaveBeenCalledWith("sample_presence", { meter: true });
    expect(view.queryByRole("button")).toBeNull();
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});
