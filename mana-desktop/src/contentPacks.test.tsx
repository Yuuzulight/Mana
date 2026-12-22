import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { ContentPacks } from "./components/ContentPacks";
import { reactToPack, usePackReaction, usePacks, watchPacks, type Catalog, type Pack } from "./contentPacks";
import type { ManaAvatarBackend } from "./avatar/types";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const pack: Pack = {
  id: "winter", revision: "1", error: null,
  manifest: { name: "Snow", avatar: "snow", actions: ["hop", "nod"], voice: "" },
};
const catalog = (...entries: Pack[]): Catalog => ({ root: "packs", entries });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("debounces add, transient saves, update and removal", async () => {
  let current = catalog();
  const publish = vi.fn();
  const stop = watchPacks(async () => current, publish);
  await vi.advanceTimersByTimeAsync(300);
  current = catalog(pack);
  await vi.advanceTimersByTimeAsync(1800);
  current = catalog();
  await vi.advanceTimersByTimeAsync(1500);
  current = catalog({ ...pack, revision: "2" });
  await vi.advanceTimersByTimeAsync(600);
  current = catalog();
  await vi.advanceTimersByTimeAsync(1800);
  expect(publish.mock.calls.map(([c]) => c.entries[0]?.revision)).toEqual([undefined, "1", "2", undefined]);
  stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("drops pending results after teardown", async () => {
  const publish = vi.fn();
  const stop = watchPacks(async () => catalog(pack), publish);
  stop();
  await vi.advanceTimersByTimeAsync(5000);
  expect(publish).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["deleted", "invalid", "disabled"])("restores default when active pack is %s", async reason => {
  vi.mocked(invoke).mockResolvedValue(catalog(pack));
  render(<ContentPacks />);
  await act(() => vi.advanceTimersByTimeAsync(300));
  const apply = screen.getByText("Apply") as HTMLButtonElement;
  expect(apply.disabled).toBe(true);
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.click(apply);
  expect(screen.getByText("Active")).toBeTruthy();
  if (reason === "disabled") fireEvent.click(screen.getByRole("checkbox"));
  else {
    vi.mocked(invoke).mockResolvedValue(reason === "deleted" ? catalog() :
      catalog({ ...pack, manifest: null, error: "Invalid WAV" }));
    await act(() => vi.advanceTimersByTimeAsync(1800));
    if (reason === "invalid") expect(screen.getByRole("alert").textContent).toBe("Invalid WAV");
  }
  expect(screen.getByText(/standard companion/)).toBeTruthy();
  expect(localStorage.getItem("mana.pack.active")).toBeNull();
});

it("cancels remaining actions on replacement", () => {
  const backend = { act: vi.fn() };
  const stop = reactToPack(pack, backend as unknown as ManaAvatarBackend);
  vi.advanceTimersByTime(0);
  stop();
  vi.advanceTimersByTime(2000);
  expect(backend.act.mock.calls).toEqual([["hop"]]);
});

it("pins audio to the scanned revision and releases the player and blob", async () => {
  const play = vi.fn().mockResolvedValue(undefined);
  const pause = vi.fn();
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: () => "blob:test", revokeObjectURL });
  vi.stubGlobal("Audio", class { play = play; pause = pause; });
  vi.mocked(invoke).mockResolvedValue(new ArrayBuffer(46));
  const stop = reactToPack({
    ...pack, manifest: { ...pack.manifest!, actions: [], voice: "reaction.wav" },
  }, {} as ManaAvatarBackend);
  await vi.advanceTimersByTimeAsync(0);
  expect(invoke).toHaveBeenCalledWith("pack_audio", { id: "winter", revision: "1" });
  expect(play).toHaveBeenCalledOnce();
  stop();
  expect(pause).toHaveBeenCalledOnce();
  expect(revokeObjectURL).toHaveBeenCalledWith("blob:test");
});

function selectWinter() {
  localStorage.setItem("mana.pack.active", pack.id);
  localStorage.setItem("mana.pack.enabled." + pack.id, "1");
}

it("keeps a running sequence through another pack edit but cancels on active revision change", async () => {
  selectWinter();
  const other = { ...pack, id: "summer" };
  vi.mocked(invoke).mockResolvedValue(catalog(pack, other));
  const { result } = renderHook(() => usePackReaction(usePacks().active));
  await act(() => vi.advanceTimersByTimeAsync(1700));
  const backend = { act: vi.fn() };
  result.current.current = reactToPack(pack, backend as unknown as ManaAvatarBackend);
  vi.mocked(invoke).mockResolvedValue(catalog({ ...pack }, { ...other, revision: "2" }));
  await act(() => vi.advanceTimersByTimeAsync(400));
  await act(() => vi.advanceTimersByTimeAsync(600));
  expect(backend.act.mock.calls).toEqual([["hop"], ["nod"]]);
  await act(() => vi.advanceTimersByTimeAsync(800));
  result.current.current = reactToPack(pack, backend as unknown as ManaAvatarBackend);
  vi.mocked(invoke).mockResolvedValue(catalog({ ...pack, revision: "3" }, other));
  await act(() => vi.advanceTimersByTimeAsync(400));
  await act(() => vi.advanceTimersByTimeAsync(600));
  expect(backend.act.mock.calls).toEqual([["hop"], ["nod"], ["hop"]]);
});

it("shows rejected playback in Settings for the active revision", async () => {
  selectWinter();
  const voiced = { ...pack, manifest: { ...pack.manifest!, actions: [], voice: "reaction.wav" } };
  vi.mocked(invoke).mockResolvedValue(catalog(voiced));
  render(<ContentPacks />);
  await act(() => vi.advanceTimersByTimeAsync(300));
  vi.stubGlobal("URL", { createObjectURL: () => "blob:test", revokeObjectURL: vi.fn() });
  vi.stubGlobal("Audio", class {
    play = vi.fn().mockRejectedValue(new Error("device unavailable"));
    pause = vi.fn();
  });
  vi.mocked(invoke).mockResolvedValueOnce(new ArrayBuffer(46));
  const stop = reactToPack(voiced, {} as ManaAvatarBackend);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByRole("alert").textContent).toContain("device unavailable");
  stop();
});
