// #1541: one poller for GET /background-tasks, shared by every view that shows
// tasks (the Tasks rail and the live cards pinned in chat), so they always
// read the same snapshot and never disagree.
//
// It only polls while something on screen is subscribed and the window is
// visible: every ACTIVE_POLL_MS while a task is running or waiting for me,
// every IDLE_POLL_MS otherwise. Cheap enough to leave open while gaming.
// ponytail: polling, not push; switch to /ws/tray change events if this ever
// shows up in a profile.
import { useSyncExternalStore } from "react";
import type { ManaBackendClient } from "./backendClient";
import type { BackgroundTask } from "../types/mana";

export const ACTIVE_POLL_MS = 3000;
export const IDLE_POLL_MS = 15000;

const listeners = new Set<() => void>();
// null until the first fetch lands (a pinned card shouldn't call its task finished yet)
let snapshot: BackgroundTask[] | null = null;
let client: ManaBackendClient | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let inFlight: Promise<void> | null = null;

const isLive = (t: BackgroundTask) => t.status === "running" || t.status === "waiting";
const hidden = () => typeof document !== "undefined" && document.hidden;

function schedule() {
  if (timer || listeners.size === 0 || hidden()) return;
  timer = setTimeout(() => {
    timer = undefined;
    void refreshBackgroundTasks();
  }, snapshot?.some(isLive) ? ACTIVE_POLL_MS : IDLE_POLL_MS);
}

// Fetch now (e.g. after Cancel), then carry on with the normal cadence.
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
      .then((r) => {
        snapshot = Array.isArray(r?.tasks) ? r.tasks : [];
        listeners.forEach((l) => l());
      })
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
  if (listeners.size === 1) void refreshBackgroundTasks();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (!hidden()) void refreshBackgroundTasks();
  });
}

export function useBackgroundTasks(c: ManaBackendClient): BackgroundTask[] | null {
  client = c;
  return useSyncExternalStore(subscribe, () => snapshot);
}

// Tests only: forget the shared state between cases.
export function resetBackgroundTasksForTests() {
  if (timer) clearTimeout(timer);
  timer = undefined;
  snapshot = null;
  client = null;
  inFlight = null;
  listeners.clear();
}
