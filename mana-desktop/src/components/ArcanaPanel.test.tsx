import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ManaBackendClient } from "../api/backendClient";
import { ArcanaPanel, safeLink } from "./ArcanaPanel";
import type { Action } from "../arcana/index.mjs";

afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers(); });

async function setup() {
  vi.useFakeTimers();
  const state = { ok: true, active: "one", sessionId: "s", profile: " p ", history: [
    { id: 1, pageId: "one", op: "reload", ok: true },
  ], pending: [] as { id: string; summary: string }[] };
  const client = new ManaBackendClient();
  const url = "https://example.org/";
  const calls: Action[] = [];
  const signals: AbortSignal[] = [];
  let offline = false;
  const request = vi.fn(async ({ action }: { action: Action }, signal: AbortSignal) => {
    if (offline) throw Error("offline");
    if (action.op === "state") return structuredClone(state);
    calls.push(action);
    signals.push(signal);
    if (action.op === "tabs") return { ok: true, tabs: [{ targetId: "one", title: "<svg onload=bad>", url }] };
    if (action.op === "open") return { ok: true, pageId: "new" };
    if (action.op === "snapshot") return { ok: true, snapshot: { url, revision: "v", elements: [
      { reference: "e1", role: "textbox", name: "Search" },
    ] } };
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  client.browserPanel = request as unknown as ManaBackendClient["browserPanel"];
  const view = render(<ArcanaPanel client={client} />);
  const tick = async () => act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await act(async () => {});
  const click = async (text: string) => act(async () => { fireEvent.click(screen.getByText(text)); });
  return { state, view, click, tick, calls, signals, client, disconnect: (value: boolean) => { offline = value; } };
}

test("workspace restore uses ordered IDs, escapes titles and keeps profile whitespace significant", async () => {
  const { state, tick, calls, signals, click, view } = await setup();
  fireEvent.change(screen.getByPlaceholderText("Workspace name"), { target: { value: "<img src=x>" } });
  await click("Save current tabs");
  await click("Restore");
  expect(calls).toEqual([{ op: "tabs" }, { op: "open", url: "https://example.org/" }, { op: "activate", pageId: "new" }]);
  expect(view.container.querySelector("img,svg")).toBeNull();
  state.profile = "p";
  state.history = [];
  await tick();
  expect(signals[signals.length - 1]?.aborted).toBe(true);
  expect(screen.queryByText("Restore")).toBeNull();
  expect(screen.queryByText(/reload/)).toBeNull();
  state.profile = " p ";
  await tick();
  expect(screen.getByText("Restore")).toBeInTheDocument();
});

test("run binds snapshot revision, hides inputs, aborts on tab change and preserves one inspector on reconnect", async () => {
  const { state, calls, signals, click, tick, view, disconnect } = await setup();
  await click("Preview");
  fireEvent.change(screen.getByLabelText("query"), { target: { value: "private" } });
  await click("Run / retry stopped step");
  expect(calls.map(a => a.op)).toEqual(["snapshot", "fill"]);
  expect(calls[1]).toMatchObject({ revision: "v", ref: "e1", value: "private" });
  expect(view.container.textContent).not.toContain("private");
  state.active = "two";
  await tick();
  expect(signals[1].aborted).toBe(true);
  expect(screen.queryByText("Cancel")).toBeNull();
  disconnect(true);
  await tick();
  expect(screen.queryByText("Routines")).toBeNull();
  disconnect(false);
  await tick();
  expect(screen.getAllByText(/reload/)).toHaveLength(1);
  expect(screen.getAllByText(/reconnect/)).toHaveLength(1);
  await click("Clear history");
  await tick();
  expect(screen.queryByText(/reload/)).toBeNull();
  await click("Preview");
  await click("Run / retry stopped step");
  view.unmount();
  expect(signals[signals.length - 1]?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

test("approvals only resolve on explicit choice and unsafe blocked links are inert", async () => {
  const { client, state, tick, click, view } = await setup();
  const decide = vi.spyOn(client, "decideApproval").mockResolvedValue();
  state.pending = [{ id: "id", summary: "<img src=x>" }];
  await tick();
  expect(view.container.querySelector("img")).toBeNull();
  expect(decide).not.toHaveBeenCalled();
  await click("Deny");
  expect(decide).toHaveBeenCalledWith("id", "deny");
  expect(safeLink("javascript:alert(1)")).toBe(false);
  expect(safeLink("https://user@host/")).toBe(false);
  expect(safeLink("https://example.org/")).toBe(true);
});

test("replacing the backend reconnects only to the same session and retires previous requests", async () => {
  const { client, state, click, signals, view, tick } = await setup();
  await click("Preview");
  await click("Run / retry stopped step");
  const replacement = new ManaBackendClient();
  replacement.browserPanel = client.browserPanel;
  await act(async () => { view.rerender(<ArcanaPanel client={replacement} />); });
  expect(signals[1].aborted).toBe(true);
  expect(screen.getAllByText(/reconnect/)).toHaveLength(1);
  expect(screen.getAllByText(/fill.*Page operation failed/)).toHaveLength(1);
  state.sessionId = "other";
  await tick();
  expect(screen.queryByText(/fill.*Page operation failed/)).toBeNull();
  expect(screen.queryByText(/reconnect/)).toBeNull();
});

test("panel IPC carries launcher auth and cancellation to the local route", async () => {
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true }) });
  vi.stubGlobal("fetch", fetcher);
  try {
    const client = new ManaBackendClient("http://127.0.0.1:5005", "launcher");
    const { signal } = new AbortController();
    await client.browserPanel({ action: { op: "state" } }, signal);
    expect(fetcher).toHaveBeenCalledWith("http://127.0.0.1:5005/browser/panel", expect.objectContaining({
      signal, method: "POST", headers: { "Content-Type": "application/json", "x-admin-token": "launcher" },
    }));
  } finally { vi.unstubAllGlobals(); }
});

test("partial restore keeps recovery controls across polls and retries only the missing tab", async () => {
  const missing = "https://example.org/missing";
  const selected = "https://example.org/selected";
  localStorage.setItem(JSON.stringify(["arcana.v1", " p ", "workspaces"]), JSON.stringify([
    ["Pair", { active: 1, tabs: [{ url: missing }, { url: selected }] }],
  ]));
  const { client, state, click, tick } = await setup();
  const poll = client.browserPanel;
  const actions: Action[] = [];
  const opened: string[] = [];
  let fail = true;
  client.browserPanel = (async (body: { action: Action }, signal: AbortSignal) => {
    const { action } = body;
    if (action.op === "state") return poll(body, signal);
    actions.push(action);
    if (action.op === "activate") {
      state.active = action.pageId!;
      return { ok: true };
    }
    if (action.url === missing && fail) {
      fail = false;
      return { ok: false, code: "handoff_required" };
    }
    opened.push(action.url!);
    return { ok: true, pageId: action.url === selected ? "saved" : "retried" };
  }) as ManaBackendClient["browserPanel"];

  await click("Restore");
  await tick();
  await tick();
  expect(screen.getByText("Open in default browser")).toBeInTheDocument();
  expect(state.active).toBe("one");
  expect(opened).toEqual([selected]);
  await click("Retry");
  await tick();
  expect(actions).toEqual([
    { op: "open", url: missing },
    { op: "open", url: selected },
    { op: "open", url: missing, before: "saved" },
    { op: "activate", pageId: "saved" },
  ]);
  expect(opened).toEqual([selected, missing]);
  expect(state.active).toBe("saved");
  expect(screen.queryByText("Retry")).toBeNull();
});
