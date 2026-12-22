import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { displayMode, visibleDuringChat, HudRings, SidebarHud, type HudData } from "../components/DesktopHud";
import { HomeWallpaper } from "../components/HomeWallpaper";
import { AvatarStateArbiter } from "../companion/avatarState";
import { ManaBackendClient } from "../api/backendClient";
import { applyThemePreset } from "../theme/presets";
import { startPresence } from "../avatar/presence";
import { PngTuberAvatarBackend } from "../avatar/pngAdapter";

const totals = { fresh: 20, cached: 80, requests: 1, apiUsd: 0.000028, kvUsd: 0.000072 };
const data: HudData = {
  latest: { fresh: 20, cached: 80, limit: 200 },
  memory: { vram: { used: 3072, total: 4096 } },
  session: totals, rolling: totals, rates: { input: 1, cached: 0.1 },
  background: 2, profile: "coding", ramReserved: 200, vramReserved: 300,
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows measured ratios, shares theme variables and opens details without starting a drag", () => {
  const drag = vi.fn();
  const view = render(<div onPointerDown={drag}><HudRings data={data} paused={false} /></div>);
  const button = screen.getByRole("button");
  expect(button).toHaveTextContent("50%");
  expect(button).toHaveTextContent("75%");
  expect(button).toHaveTextContent("KV hit 80%");
  expect(button.querySelectorAll("svg")).toHaveLength(2);
  applyThemePreset("mana", "#112233");
  expect(button.querySelector("circle:nth-child(2)")).toHaveAttribute("stroke", "var(--mana-accent)");
  expect(document.documentElement.style.getPropertyValue("--mana-accent")).toBe("#112233");
  fireEvent.pointerDown(button);
  fireEvent.click(button);
  expect(drag).not.toHaveBeenCalled();
  expect(screen.getByText("Session").parentElement).toHaveTextContent("KV saved $0.00007");
  expect(screen.getByText("Last hour")).toBeVisible();
  expect(screen.getByText(/Reserved VRAM/)).toHaveTextContent("300 / 200");
  view.rerender(<HudRings paused={true} />);
  expect(screen.getByRole("button")).toHaveTextContent("Paused");
  expect(screen.queryByText("75%")).toBeNull();
});

it("polls once per second and aborts on suspension, hidden windows and teardown", async () => {
  vi.useFakeTimers();
  const client = new ManaBackendClient();
  const read = vi.spyOn(client, "getDesktopHud").mockResolvedValue(data);
  const view = render(<SidebarHud client={client} session="first" paused={false} />);
  await act(async () => vi.advanceTimersByTimeAsync(2999).then(() => {}));
  expect(read).toHaveBeenCalledTimes(3);
  view.rerender(<SidebarHud client={client} session="first" paused />);
  await vi.advanceTimersByTimeAsync(2000);
  expect(read).toHaveBeenCalledTimes(3);
  let hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  read.mockImplementation(() => new Promise(() => {}));
  view.rerender(<SidebarHud client={client} session="second" paused={false} />);
  expect(read).toHaveBeenLastCalledWith("second", expect.any(AbortSignal));
  expect(screen.queryByText("75%")).toBeNull();
  hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  expect(read.mock.calls[3][1].aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(4000);
  expect(read).toHaveBeenCalledTimes(4);
  view.unmount();
});

it("encodes session identifiers and authenticates the HUD request", async () => {
  const fetch = vi.fn(async () => new Response(JSON.stringify(data)));
  vi.stubGlobal("fetch", fetch);
  const client = new ManaBackendClient("http://localhost:5005", "fixture");
  await client.getDesktopHud("a&b", new AbortController().signal);
  expect(fetch).toHaveBeenCalledWith("http://localhost:5005/resources/hud?sessionId=a%26b",
    expect.objectContaining({ headers: { "x-admin-token": "fixture" } }));
});

it("preserves independent pet and ring choices while rings-only overrides them", () => {
  expect(displayMode({})).toEqual({ pet: true, rings: false, visible: true });
  expect(displayMode({ showAvatar: false }).visible).toBe(false);
  expect(displayMode({ showAvatar: false, showHudRings: true })).toEqual({ pet: false, rings: true, visible: true });
  expect(displayMode({ showAvatar: true, showHudRings: true }).pet).toBe(true);
  expect(displayMode({ showAvatar: true, ringsOnly: true })).toEqual({ pet: false, rings: true, visible: true });
});

it("steps the same original artwork aside on chat and suspends ambient motion", () => {
  const view = render(<HomeWallpaper empty paused={false} />);
  const art = view.container.querySelector("img");
  expect(art?.src).toContain("mana-idle");
  view.rerender(<HomeWallpaper empty={false} paused />);
  expect(view.container.firstChild).toHaveAttribute("data-empty", "false");
  expect(view.container.firstChild).toHaveAttribute("data-paused", "true");
  view.rerender(<HomeWallpaper empty paused={false} />);
  expect(view.container.querySelector("img")).toBe(art);
  expect(view.container.firstChild).toHaveAttribute("data-empty", "true");
});

it("distinguishes all profiles and suppresses idle cues for speech, touch and gaming", () => {
  const arbiter = new AvatarStateArbiter();
  const poses = ["default", "fast", "quality", "coding", "background"].map(profile => {
    arbiter.setWorkload(profile, 0);
    return arbiter.cue().tilt;
  });
  expect(new Set(poses).size).toBe(5);
  arbiter.setWorkload("coding", 3);
  expect(arbiter.cue().badge).toContain("3 tasks");
  arbiter.setSpeech("talking");
  expect(arbiter.cue().tilt).toBe(0);
  arbiter.setSpeech("idle");
  arbiter.pulseTouchReaction("angry");
  expect(arbiter.cue().smile).toBe(0);
  expect(arbiter.cue(true)).toEqual({ badge: "", tilt: 0, smile: 0 });
});

it("applies profile pose through the existing motion ticker and clears it during gaming", async () => {
  vi.useFakeTimers();
  const arbiter = new AvatarStateArbiter();
  arbiter.setWorkload("fast", 0);
  const backend = new PngTuberAvatarBackend();
  const run = startPresence(backend, async () => [0, 0, false], () => arbiter.resolve(),
    () => ({}), undefined, () => arbiter.cue());
  try {
    await vi.advanceTimersByTimeAsync(100);
    expect(backend.getPose().params).toMatchObject({ angleZ: 2, smile: 0.22 });
    run.suspend();
    expect(backend.getPose().params).toMatchObject({ angleZ: 0, smile: 0 });
  } finally { run.stop(); }
});

it("honors hide-with-chat when toggling the pet while rings remain enabled", () => {
  for (const showAvatar of [true, false]) {
    const settings = { showHudRings: true, showAvatar };
    expect(visibleDuringChat({ ...settings, avatarHidesWithChat: true })).toBe(false);
    expect(visibleDuringChat({ ...settings, avatarHidesWithChat: false })).toBe(true);
  }
  expect(visibleDuringChat({ showAvatar: false, showHudRings: false })).toBe(false);
});

it("keeps details readable with null, missing and non-finite pricing payloads", () => {
  const view = render(<HudRings paused={false} />);
  fireEvent.click(screen.getByRole("button"));
  for (const value of [null, undefined, NaN, Infinity, "bad", -1]) {
    const row = { ...totals, apiUsd: value, kvUsd: value };
    const invalid = { ...data, session: row, rolling: row, rates: { input: value, cached: value } };
    view.rerender(<HudRings paused={false} data={invalid as HudData} />);
    expect(screen.getByText("Session").parentElement).toHaveTextContent("API — · KV saved —");
    expect(screen.getByText("Last hour").parentElement).toHaveTextContent("API — · KV saved —");
  }
  view.rerender(<HudRings paused={false} data={{} as HudData} />);
  expect(screen.getByText("Waiting for local telemetry")).toBeVisible();
});
