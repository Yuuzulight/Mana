// #1541: one background task as a live card: status, elapsed time, time left,
// progress, its checklist and the latest thing she's doing. Used in the Tasks
// rail and pinned in chat (PinnedTaskCard); both read the same shared
// snapshot (api/backgroundTasks.ts), so they never disagree.
import { memo, useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, Clock, Hand, Pause, Play, X } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";
import { refreshBackgroundTasks, useBackgroundTasks } from "../api/backgroundTasks";
import type { BackgroundTask } from "../types/mana";
import { ChecklistSteps, StepStatusIcon } from "./TaskProgressCard";

const STATUS: Record<string, { label: string; tone: string; border: string }> = {
  running: { label: "Running", tone: "text-[var(--mana-accent)]", border: "border-l-[var(--mana-accent)]" },
  waiting: { label: "Waiting for you", tone: "text-amber-500", border: "border-l-amber-500" },
  failed: { label: "Failed", tone: "text-rose-500", border: "border-l-rose-500" },
  done: { label: "Done", tone: "text-emerald-500", border: "border-l-emerald-500" },
  paused: { label: "Paused", tone: "text-[var(--mana-muted)]", border: "border-l-[var(--mana-border)]" },
  scheduled: { label: "Scheduled", tone: "text-[var(--mana-muted)]", border: "border-l-[var(--mana-border)]" },
  cancelled: { label: "Cancelled", tone: "text-[var(--mana-muted)]", border: "border-l-[var(--mana-border)]" },
};

const KIND: Record<string, string> = {
  research: "Deep research",
  "self-work": "Self-work",
  agent: "Reply",
  model: "Model",
  reminder: "Reminder",
  cron: "Scheduled job",
  embeddings: "Memory index",
  "attachment-batch": "Local file analysis",
};

// "45s", "12m 03s", "2h 05m"
export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m ${String(sec).padStart(2, "0")}s`;
  return `${sec}s`;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function StatusIcon({ status }: { status: string }) {
  if (status === "running") return <StepStatusIcon status="in_progress" />;
  if (status === "done") return <StepStatusIcon status="done" />;
  if (status === "failed") return <StepStatusIcon status="failed" />;
  if (status === "waiting") return <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" aria-label="Waiting for you" />;
  if (status === "paused") return <Pause className="h-4 w-4 shrink-0 text-[var(--mana-muted)]" aria-label="Paused" />;
  return <Clock className="h-4 w-4 shrink-0 text-[var(--mana-muted)]" aria-label="Scheduled" />;
}

interface LiveTaskCardProps {
  task: BackgroundTask;
  onCancel?: (task: BackgroundTask) => void;
  // #491: pause (no note) or, when paused, hand back with an optional note.
  onHandoff?: (task: BackgroundTask, note?: string) => void;
}

function LiveTaskCardInner({ task, onCancel, onHandoff }: LiveTaskCardProps) {
  const running = task.status === "running";
  const paused = Boolean(task.paused);
  const open = running || task.status === "waiting" || paused;
  const [note, setNote] = useState("");
  const now = useNow(open);
  const style = STATUS[task.status] ?? STATUS.scheduled;
  const started = task.startedAt ? Date.parse(task.startedAt) : NaN;
  const ended = task.endedAt ? Date.parse(task.endedAt) : open ? now : NaN;
  const elapsed = Number.isFinite(started) && Number.isFinite(ended) ? (ended - started) / 1000 : undefined;
  const pct = task.progress && task.progress.total > 0 ? Math.min(100, (task.progress.done / task.progress.total) * 100) : undefined;
  const latest = open ? task.currentAction || task.detail : task.status === "failed" ? task.detail : undefined;
  const meta = [
    KIND[task.kind] ?? task.kind,
    elapsed === undefined
      ? undefined
      : running
        ? `running ${formatDuration(elapsed)}`
        : task.status === "waiting" || paused
          ? `started ${formatDuration(elapsed)} ago`
          : `took ${formatDuration(elapsed)}`,
    running && task.etaSeconds ? `about ${formatDuration(task.etaSeconds)} left` : undefined,
  ].filter(Boolean);

  return (
    <div
      className={`w-full max-w-xl rounded-xl border border-[var(--mana-border)] border-l-[3px] ${style.border} bg-[var(--mana-panel)] px-3.5 py-3 shadow-sm space-y-2`}
      role="region"
      aria-label={`Task: ${task.title}`}
      data-status={task.status}
    >
      <div className="flex items-start gap-2.5">
        <StatusIcon status={task.status} />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline justify-between gap-2">
            <span className="truncate text-[13.5px] font-medium text-[var(--mana-text)]" title={task.title}>
              {task.title}
            </span>
            <span className={`shrink-0 text-[11px] font-medium ${style.tone}`}>{style.label}</span>
          </div>
          <div className="text-[11px] text-[var(--mana-muted)]">{meta.join(" · ")}</div>
        </div>
      </div>

      {pct !== undefined && (
        <div className="space-y-1">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--mana-panel2)]">
            <div className="h-full rounded-full bg-[var(--mana-accent)] transition-[width] duration-500" style={{ width: `${pct}%` }} />
          </div>
          <div className="text-[10.5px] text-[var(--mana-muted)]">
            {task.progress!.done} of {task.progress!.total} {task.progress!.unit === "ms" ? "" : task.progress!.unit ?? ""}
          </div>
        </div>
      )}

      {task.steps && task.steps.length > 0 && <ChecklistSteps steps={task.steps} compact />}

      {latest && (
        <div className={`text-[12px] leading-snug ${task.status === "failed" ? "text-rose-500" : "text-[var(--mana-text)]/85"}`}>
          {running ? "Now: " : ""}
          {latest}
        </div>
      )}

      {onHandoff && paused && (
        <div className="space-y-1.5">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            placeholder="What you did or want next (optional)"
            aria-label="Note for Mana"
            className="w-full resize-none rounded-md border border-[var(--mana-border)] bg-[var(--mana-panel2)] px-2 py-1 text-[12px] text-[var(--mana-text)] placeholder:text-[var(--mana-muted)] focus:border-[var(--mana-accent)] focus:outline-none"
          />
        </div>
      )}

      {((onHandoff && task.canPause) || (onCancel && task.canCancel)) && (
        <div className="flex items-center gap-1">
          {onHandoff && task.canPause && (
            <button
              type="button"
              onClick={() => {
                onHandoff(task, paused ? note.trim() || undefined : undefined);
                setNote("");
              }}
              className="flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-[var(--mana-accent)] hover:bg-[var(--mana-accent)]/10"
              title={paused ? "Let Mana carry on from here" : "Pause at the next step so you can take over"}
            >
              {paused ? <Play className="h-3 w-3" /> : <Hand className="h-3 w-3" />} {paused ? "Hand back" : "Take over"}
            </button>
          )}
          {onCancel && task.canCancel && (
            <button
              type="button"
              onClick={() => onCancel(task)}
              className="flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-rose-400 hover:bg-rose-500/10"
            >
              <X className="h-3 w-3" /> Stop
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// Redraw a card only when its own task changed.
export const LiveTaskCard = memo(
  LiveTaskCardInner,
  (a, b) => a.onCancel === b.onCancel && a.onHandoff === b.onHandoff && JSON.stringify(a.task) === JSON.stringify(b.task)
);

// A card pinned in chat: follows one task by id from the shared snapshot.
export function PinnedTaskCard({ client, taskId }: { client: ManaBackendClient; taskId: string }) {
  const tasks = useBackgroundTasks(client);
  const onCancel = useCallback((t: BackgroundTask) => void cancelTask(client, t), [client]);
  const onHandoff = useCallback((t: BackgroundTask, note?: string) => void handoffTask(client, t, note), [client]);
  if (tasks === null) return null; // first fetch still on its way
  const task = tasks.find((t) => t.id === taskId);
  if (!task) {
    return (
      <div className="flex w-full max-w-xl items-center gap-2 rounded-xl border border-dashed border-[var(--mana-border)] px-3.5 py-2 text-[12px] text-[var(--mana-muted)]">
        <Check className="h-3.5 w-3.5" /> This task has finished and is no longer listed.
      </div>
    );
  }
  return <LiveTaskCard task={task} onCancel={onCancel} onHandoff={onHandoff} />;
}

// #491: pause a running task, or hand a paused one back with an optional note.
export async function handoffTask(client: ManaBackendClient, task: BackgroundTask, note?: string) {
  try {
    if (task.paused) await client.resumeBackgroundTask(task.id, note);
    else await client.pauseBackgroundTask(task.id);
  } finally {
    await refreshBackgroundTasks();
  }
}

export async function cancelTask(client: ManaBackendClient, task: BackgroundTask) {
  try {
    await client.cancelBackgroundTask(task.id);
  } finally {
    await refreshBackgroundTasks();
  }
}
