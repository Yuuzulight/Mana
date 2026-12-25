import { describe, it, expect, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryAndResearchPanel } from "../components/MemoryAndResearchPanel";
import { ManaBackendClient } from "../api/backendClient";
import type { MemoryScopeStatus } from "../types/mana";

// #1596: the memory panel's stream-safe indicator and per-fact visibility.
const PRIVATE: MemoryScopeStatus = {
  scope: "private",
  mode: "auto",
  reasons: [],
  engagedAt: null,
  detectedApps: [],
  signals: [],
  autoDetect: true,
};
const STREAM_SAFE: MemoryScopeStatus = {
  ...PRIVATE,
  scope: "public",
  reasons: ["obs64.exe is running"],
  engagedAt: "2026-12-01T20:00:00.000Z",
  detectedApps: ["obs64.exe"],
};

const FACTS = [
  { key: "therapist", text: "Sees Dr. Mori on Tuesdays", visibility: "private" },
  { key: "favorite game", text: "Plays Celeste", visibility: "public" },
];

function makeClient(scope: MemoryScopeStatus) {
  return {
    getMemoryFacts: vi.fn().mockResolvedValue({ facts: FACTS }),
    getMemoryGraph: vi.fn().mockResolvedValue({ nodes: [], edges: [] }),
    getMemoryScope: vi.fn().mockResolvedValue(scope),
    setMemoryScopeMode: vi.fn().mockResolvedValue({ ...PRIVATE, scope: "public", mode: "public", reasons: ["switched on by you"] }),
    setMemoryFactVisibility: vi.fn().mockResolvedValue({ ok: true }),
  } as unknown as ManaBackendClient;
}

describe("memory scope in the memory panel", () => {
  it("shows every fact in private scope and lets a fact be made public", async () => {
    const client = makeClient(PRIVATE);
    render(<MemoryAndResearchPanel client={client} mode="memory" />);
    expect(await screen.findByText("Private: all memory")).toBeTruthy();
    expect(await screen.findByText("Sees Dr. Mori on Tuesdays")).toBeTruthy();

    fireEvent.click(screen.getByLabelText("Make fact public"));
    await waitFor(() => expect(client.setMemoryFactVisibility).toHaveBeenCalledWith("therapist", "public"));
  });

  it("masks private facts while stream-safe is on and says why", async () => {
    render(<MemoryAndResearchPanel client={makeClient(STREAM_SAFE)} mode="memory" />);
    expect(await screen.findByText("Stream-safe: public memory only")).toBeTruthy();
    expect(screen.getByText("obs64.exe is running")).toBeTruthy();
    expect(await screen.findByText("Plays Celeste")).toBeTruthy();
    expect(screen.queryByText("Sees Dr. Mori on Tuesdays")).toBeNull();
    expect(screen.queryByText("therapist")).toBeNull();
    expect(screen.getByText(/Private fact, hidden while stream-safe is on/)).toBeTruthy();
  });

  it("keeps private facts hidden when scope cannot be verified", async () => {
    const client = makeClient(PRIVATE);
    client.getMemoryScope = async () => { throw new Error("Scope unavailable"); };
    render(<MemoryAndResearchPanel client={client} mode="memory" />);
    await screen.findByText("Scope unavailable");
    await screen.findByText("Plays Celeste");
    expect(screen.queryByText("therapist")).toBeNull();
    expect(screen.queryByText("Sees Dr. Mori on Tuesdays")).toBeNull();
  });

  it("ignores an older private GET after On succeeds", async () => {
    const client = makeClient(PRIVATE);
    let finish!: (status: MemoryScopeStatus) => void;
    client.getMemoryScope = () => new Promise((resolve) => { finish = resolve; });
    render(<MemoryAndResearchPanel client={client} mode="memory" />);
    await screen.findByText("Plays Celeste");
    fireEvent.click(screen.getByRole("button", { name: "On" }));
    await screen.findByText("Stream-safe: public memory only");
    await act(async () => finish(PRIVATE));
    expect(screen.getByText("Stream-safe: public memory only")).toBeTruthy();
    expect(screen.queryByText("therapist")).toBeNull();
  });

  it("masks on timeout and accepts a slow public read across polling ticks", async () => {
    vi.useFakeTimers();
    const client = makeClient(PRIVATE);
    const read = vi.fn().mockResolvedValueOnce(PRIVATE).mockImplementation(() =>
      new Promise(resolve => setTimeout(() => resolve(STREAM_SAFE), 6500)));
    client.getMemoryScope = read;
    const view = render(<MemoryAndResearchPanel client={client} mode="memory" />);
    try {
      const advance = async (ms: number) => {
        await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      };
      await advance(0);
      expect(screen.getByText("therapist")).toBeTruthy();
      await advance(10000);
      expect(read).toHaveBeenCalledTimes(2);
      expect(screen.getByText("Memory scope check timed out")).toBeTruthy();
      expect(screen.queryByText("therapist")).toBeNull();
      await advance(1500);
      expect(screen.getByText("Stream-safe: public memory only")).toBeTruthy();
      expect(screen.queryByText("Sees Dr. Mori on Tuesdays")).toBeNull();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("switches the mode from the indicator", async () => {
    const client = makeClient(PRIVATE);
    render(<MemoryAndResearchPanel client={client} mode="memory" />);
    await screen.findByText("Private: all memory");
    fireEvent.click(screen.getByRole("button", { name: "On" }));
    await waitFor(() => expect(client.setMemoryScopeMode).toHaveBeenCalledWith("public"));
    expect(await screen.findByText("Stream-safe: public memory only")).toBeTruthy();
  });
});

it("never carries an archive hold to a replacement or restores archived actions on refresh", async () => {
  const client = makeClient(PRIVATE);
  const original = { ...FACTS[1], id: "original", archiveVersion: "version-a" };
  const archived = { ...original, status: "archived" };
  const replacement = { ...original, id: "new", archiveVersion: "version-b", text: "New game" };
  const facts = vi.mocked(client.getMemoryFacts);
  facts.mockResolvedValueOnce({ facts: [original] })
    .mockResolvedValueOnce({ facts: [archived, replacement] })
    .mockResolvedValue({ facts: [archived, { ...replacement, status: "archived" }] });
  client.archiveMemoryFact = vi.fn().mockResolvedValue(undefined);
  render(<MemoryAndResearchPanel client={client} mode="memory" />);
  const first = await screen.findByLabelText(/Archive fact/);
  vi.useFakeTimers();
  try {
    fireEvent.keyDown(first, { key: "Enter" });
    await act(async () => { fireEvent.click(screen.getByTitle("Refresh memory")); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(client.archiveMemoryFact).not.toHaveBeenCalled();
    expect(screen.queryByText(original.text)).toBeNull();
    expect(screen.getByText(replacement.text)).toBeTruthy();
    fireEvent.keyDown(screen.getByLabelText(/Archive fact/), { key: "Enter" });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    await act(async () => { fireEvent.click(screen.getByTitle("Refresh memory")); });
    expect(screen.queryByLabelText(/Archive fact/)).toBeNull();
    expect(client.archiveMemoryFact).toHaveBeenCalledTimes(1);
    expect(client.archiveMemoryFact).toHaveBeenCalledWith(original.key, "version-b");
  } finally {
    vi.useRealTimers();
  }
});

it("sends the displayed version even when the key changes owners before the hold finishes", async () => {
  const client = makeClient(PRIVATE);
  const a = { ...FACTS[1], id: "A", archiveVersion: "version-a" };
  const b = { ...a, id: "B", text: "Replacement", archiveVersion: "version-b", status: "active" };
  vi.mocked(client.getMemoryFacts).mockResolvedValueOnce({ facts: [a] })
    .mockResolvedValue({ facts: [{ ...a, status: "archived" }, b] });
  const api = new ManaBackendClient();
  client.archiveMemoryFact = api.archiveMemoryFact.bind(api);
  render(<MemoryAndResearchPanel client={client} mode="memory" />);
  const button = await screen.findByLabelText(/Archive fact/);
  const post = vi.fn(async (_url: string, init: RequestInit) => {
    const { expectedVersion } = JSON.parse(String(init.body));
    if (!expectedVersion || expectedVersion === b.archiveVersion) b.status = "archived";
    return new Response(JSON.stringify({ error: "changed" }), { status: 409 });
  });
  vi.stubGlobal("fetch", post);
  vi.useFakeTimers();
  try {
    fireEvent.keyDown(button, { key: "Enter" });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toContain("/favorite%20game/archive");
    expect(JSON.parse(String(post.mock.calls[0][1].body))).toEqual({ expectedVersion: "version-a" });
    expect(b.status).toBe("active");
    expect(screen.getByText(b.text)).toBeTruthy();
    expect(screen.queryByText(a.text)).toBeNull();
    expect(screen.getByLabelText(/Archive fact/)).not.toBe(button);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
