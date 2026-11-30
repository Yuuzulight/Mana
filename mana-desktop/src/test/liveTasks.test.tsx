// #1541: live task cards and the shared background-task poller.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import type { ManaBackendClient } from "../api/backendClient";
import {
  ACTIVE_POLL_MS,
  IDLE_POLL_MS,
  resetBackgroundTasksForTests,
} from "../api/backgroundTasks";
import { LiveTaskCard, PinnedTaskCard, formatDuration } from "../components/LiveTaskCard";
import type { BackgroundTask } from "../types/mana";

const NOW = Date.parse("2026-11-30T12:00:00Z");

const research: BackgroundTask = {
  id: "research:j1",
  kind: "research",
  title: "Research: GPUs",
  status: "running",
  startedAt: new Date(NOW - 125_000).toISOString(),
  progress: { done: 2, total: 8, unit: "sources" },
  etaSeconds: 375,
  currentAction: "Reading source 3 of 8",
  steps: [
    { title: "Plan the searches", status: "done" },
    { title: "Read the sources", status: "in_progress" },
    { title: "Write the report", status: "pending" },
  ],
  canCancel: true,
};

function fakeClient(sequence: BackgroundTask[][]) {
  let call = 0;
  const getBackgroundTasks = vi.fn(async () => ({ tasks: sequence[Math.min(call++, sequence.length - 1)] }));
  return { client: { getBackgroundTasks, cancelBackgroundTask: vi.fn(async () => {}) } as unknown as ManaBackendClient, getBackgroundTasks };
}

describe("live task cards (#1541)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    resetBackgroundTasksForTests();
  });
  afterEach(() => {
    resetBackgroundTasksForTests();
    vi.useRealTimers();
  });

  it("formats durations the way the cards read them", () => {
    expect(formatDuration(45)).toBe("45s");
    expect(formatDuration(723)).toBe("12m 03s");
    expect(formatDuration(7500)).toBe("2h 05m");
  });

  it("shows status, elapsed, time left, progress, checklist and the latest step", () => {
    render(<LiveTaskCard task={research} onCancel={() => {}} />);
    expect(screen.getByText("Running")).toBeInTheDocument();
    expect(screen.getByText(/Deep research · running 2m 05s · about 6m 15s left/)).toBeInTheDocument();
    expect(screen.getByText("2 of 8 sources")).toBeInTheDocument();
    expect(screen.getByText("Read the sources").closest("li")).toHaveAttribute("data-status", "in_progress");
    expect(screen.getByText(/Now: Reading source 3 of 8/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Stop/ })).toBeInTheDocument();
  });

  it("marks a failed or waiting task clearly instead of leaving it on its last step", () => {
    const { rerender } = render(<LiveTaskCard task={{ ...research, status: "failed", detail: "Search backend offline", canCancel: false }} />);
    expect(screen.getByRole("region")).toHaveAttribute("data-status", "failed");
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("Search backend offline")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Stop/ })).toBeNull();
    rerender(<LiveTaskCard task={{ ...research, status: "waiting", currentAction: "Needs your OK to open a PR" }} />);
    expect(screen.getByText("Waiting for you")).toBeInTheDocument();
    expect(screen.getByText(/started 2m 05s ago/)).toBeInTheDocument();
    expect(screen.getByText("Needs your OK to open a PR")).toBeInTheDocument(); // no "Now:" while it waits
  });

  it("a pinned card follows its task by id and keeps updating", async () => {
    const step2 = { ...research, progress: { done: 5, total: 8, unit: "sources" }, currentAction: "Reading source 6 of 8" };
    const { client } = fakeClient([[research], [step2]]);
    render(<PinnedTaskCard client={client} taskId="research:j1" />);
    await act(async () => {});
    expect(screen.getByText("2 of 8 sources")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS);
    });
    expect(screen.getByText("5 of 8 sources")).toBeInTheDocument();
    expect(screen.getByText(/Reading source 6 of 8/)).toBeInTheDocument();
  });

  it("says nothing before the first fetch, and says so once a task is gone", async () => {
    const { client } = fakeClient([[]]);
    const { container } = render(<PinnedTaskCard client={client} taskId="research:gone" />);
    expect(container).toBeEmptyDOMElement();
    await act(async () => {});
    expect(screen.getByText(/finished and is no longer listed/)).toBeInTheDocument();
  });

  it("polls fast only while something is live, and stops when nothing is shown", async () => {
    const done = { ...research, status: "done" as const, endedAt: new Date(NOW).toISOString() };
    const { client, getBackgroundTasks } = fakeClient([[done]]);
    const view = render(<PinnedTaskCard client={client} taskId="research:j1" />);
    await act(async () => {});
    expect(getBackgroundTasks).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS * 2);
    });
    expect(getBackgroundTasks).toHaveBeenCalledTimes(1); // nothing live: the slow cadence
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_POLL_MS);
    });
    expect(getBackgroundTasks).toHaveBeenCalledTimes(2);
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_POLL_MS * 3);
    });
    expect(getBackgroundTasks).toHaveBeenCalledTimes(2); // no one watching: no polling
  });
});

// #1569: pushed over GET /background-tasks/events; polling only while that's down.
function streamingClient(initial: BackgroundTask[]) {
  let push: (tasks: BackgroundTask[]) => void = () => {};
  let end: () => void = () => {};
  const getBackgroundTasks = vi.fn(async () => ({ tasks: initial }));
  const streamBackgroundTasks = vi.fn(
    (onTasks: (tasks: BackgroundTask[]) => void, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        push = onTasks;
        end = resolve;
        signal?.addEventListener("abort", () => resolve());
      })
  );
  const client = { getBackgroundTasks, streamBackgroundTasks, cancelBackgroundTask: vi.fn(async () => {}) } as unknown as ManaBackendClient;
  return { client, getBackgroundTasks, streamBackgroundTasks, push: (t: BackgroundTask[]) => push(t), end: () => end() };
}

describe("pushed task updates (#1569)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    resetBackgroundTasksForTests();
  });
  afterEach(() => {
    resetBackgroundTasksForTests();
    vi.useRealTimers();
  });

  it("shows a pushed change at once and doesn't poll while the stream is up", async () => {
    const s = streamingClient([research]);
    const view = render(<PinnedTaskCard client={s.client} taskId="research:j1" />);
    await act(async () => {});
    expect(screen.getByText("2 of 8 sources")).toBeInTheDocument();
    act(() => s.push([{ ...research, progress: { done: 5, total: 8, unit: "sources" } }]));
    expect(screen.getByText("5 of 8 sources")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_POLL_MS * 4);
    });
    expect(s.getBackgroundTasks).toHaveBeenCalledTimes(1); // the first fetch only
    view.unmount();
    expect(s.streamBackgroundTasks.mock.calls[0][1]?.aborted).toBe(true);
  });

  it("polls while the stream is down and reconnects on the next poll", async () => {
    const s = streamingClient([research]);
    render(<PinnedTaskCard client={s.client} taskId="research:j1" />);
    await act(async () => {});
    await act(async () => s.end());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ACTIVE_POLL_MS);
    });
    expect(s.getBackgroundTasks).toHaveBeenCalledTimes(2);
    expect(s.streamBackgroundTasks).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(IDLE_POLL_MS * 2);
    });
    expect(s.getBackgroundTasks).toHaveBeenCalledTimes(2); // back on the stream
  });
});
