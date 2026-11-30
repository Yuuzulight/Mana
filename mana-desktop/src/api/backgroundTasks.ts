// #1541: one shared snapshot of the background tasks, used by every view that
// shows them (the Tasks rail and the live cards pinned in chat), so they
// always read the same thing and never disagree.
//
// #1569: it's pushed. While something on screen is subscribed and the window
// is visible, GET /background-tasks/events streams the list each time it
// changes. Only while that stream is down (backend restarting, or an older
// one without it) does it fall back to polling GET /background-tasks: every
// ACTIVE_POLL_MS while a task is running or waiting for me, IDLE_POLL_MS
// otherwise, retrying the stream on each poll.
import { useSyncExternalStore } from "react";
import type { ManaBackendClient } from "./backendClient";
import type { BackgroundTask } from "../types/mana";

export const ACTIVE_POLL_MS = 3000;
export const IDLE_POLL_MS = 15000;

const listeners = new Set<() => void>();
// null until the first list lands (a pinned card shouldn't call its task finished yet)
let snapshot: BackgroundTask[] | null = null;
let client: ManaBackendClient | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let inFlight: Promise<void> | null = null;
let stream: AbortController | null = null;

const isLive = (t: BackgroundTask) => t.status === "running" || t.status === "waiting";
const hidden = () => typeof document !== "undefined" && document.hidden;
const watched = () => listeners.size > 0 && !hidden();

function publish(tasks: BackgroundTask[]) {
  snapshot = tasks;
  listeners.forEach((l) => l());
}

// The fallback poll; nothing to do while the stream is up.
function schedule() {
  if (timer || stream || inFlight || !watched()) return;
  timer = setTimeout(() => {
    timer = undefined;
    void refreshBackgroundTasks();
    connect();
  }, snapshot?.some(isLive) ? ACTIVE_POLL_MS : IDLE_POLL_MS);
}

function connect() {
  if (stream || !client || !watched()) return;
  const ctl = new AbortController();
  stream = ctl;
  const c = client;
  Promise.resolve()
    .then(() => c.streamBackgroundTasks(publish, ctl.signal))
    .catch(() => {
      // can't open, or dropped: poll until the next retry works
    })
    .finally(() => {
      if (stream !== ctl) return; // closed on purpose
      stream = null;
      schedule();
    });
}

function disconnect() {
  stream?.abort();
  stream = null;
}

// Fetch now (e.g. after Cancel), whether or not the stream is up.
export function refreshBackgroundTasks(): Promise<void> {
  if (timer) {
    clearTimeout(timer);
    timer = undefined;
  }
  if (!client || listeners.size === 0) return Promise.resolve();
  if (!inFlight) {
    const c = client;
    inFlight = c
      .getBackgroundTasks()
      .then((r) => publish(Array.isArray(r?.tasks) ? r.tasks : []))
      .catch(() => {
        // backend offline: keep the last snapshot and try again later
      })
      .finally(() => {
        inFlight = null;
        schedule();
      });
  }
  return inFlight;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    void refreshBackgroundTasks();
    connect();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      disconnect();
      if (timer) clearTimeout(timer);
      timer = undefined;
    }
  };
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (hidden()) {
      disconnect();
      return;
    }
    void refreshBackgroundTasks();
    connect();
  });
}

export function useBackgroundTasks(c: ManaBackendClient): BackgroundTask[] | null {
  client = c;
  return useSyncExternalStore(subscribe, () => snapshot);
}

// Tests only: forget the shared state between cases.
export function resetBackgroundTasksForTests() {
  disconnect();
  if (timer) clearTimeout(timer);
  timer = undefined;
  snapshot = null;
  client = null;
  inFlight = null;
  listeners.clear();
}
