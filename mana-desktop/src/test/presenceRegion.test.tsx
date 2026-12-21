import { act, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import CompanionApp from "../companion/CompanionApp";

const gameMode = vi.hoisted(() => vi.fn());
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
const events = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({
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
  createAvatarBackend: () => ({ setGameMode: gameMode, touch: vi.fn(), setParams: vi.fn(), mount: vi.fn(), load: vi.fn(), dispose: vi.fn() }),
}));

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
    await vi.advanceTimersByTimeAsync(66);
    expect(invoke).toHaveBeenCalledWith("sample_presence", { meter: true });
    events.get("presence-game")!({ payload: true });
    expect(gameMode).toHaveBeenLastCalledWith(true);
    invoke.mockClear();
    await vi.advanceTimersByTimeAsync(1800);
    expect(invoke).not.toHaveBeenCalled();
    events.get("presence-game")!({ payload: false });
    await vi.advanceTimersByTimeAsync(850);
    expect(invoke).toHaveBeenCalledWith("sample_presence", { meter: true });
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});
