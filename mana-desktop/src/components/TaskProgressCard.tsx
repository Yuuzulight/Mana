import { Check, X, Minus } from "lucide-react";
import type { TaskChecklistStep, TaskStepStatus } from "../types/mana";

interface TaskProgressCardProps {
  steps: TaskChecklistStep[];
}

export function StepStatusIcon({ status }: { status: TaskStepStatus }) {
  if (status === "in_progress") {
    return (
      <span
        className="relative flex h-4 w-4 shrink-0 items-center justify-center text-[var(--mana-text)]"
        role="img"
        aria-label="In progress"
      >
        <svg className="h-4 w-4 animate-spin" viewBox="0 0 16 16" aria-hidden="true">
          <circle
            cx="8"
            cy="8"
            r="6"
            fill="none"
            stroke="currentColor"
            strokeOpacity="0.2"
            strokeWidth="1.75"
          />
          <path
            d="M8 2a6 6 0 0 1 6 6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
        </svg>
      </span>
    );
  }

  if (status === "done") {
    return (
      <span
        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-500"
        role="img"
        aria-label="Done"
      >
        <Check className="h-3 w-3 stroke-[2.5]" aria-hidden="true" />
      </span>
    );
  }

  if (status === "failed") {
    return (
      <span
        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-rose-500/15 text-rose-500"
        role="img"
        aria-label="Failed"
      >
        <X className="h-3 w-3 stroke-[2.5]" aria-hidden="true" />
      </span>
    );
  }

  if (status === "skipped") {
    return (
      <span
        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-[var(--mana-border)] text-[var(--mana-muted)]/70"
        role="img"
        aria-label="Skipped"
      >
        <Minus className="h-2.5 w-2.5" aria-hidden="true" />
      </span>
    );
  }

  return (
    <span
      className="flex h-4 w-4 shrink-0 items-center justify-center text-[var(--mana-muted)]/80"
      role="img"
      aria-label="Pending"
    >
      <svg className="h-4 w-4" viewBox="0 0 16 16" aria-hidden="true">
        <circle
          cx="8"
          cy="8"
          r="6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeDasharray="2.3 2.1"
        />
      </svg>
    </span>
  );
}

export function normalizeChecklistSteps(
  raw: { title?: string; label?: string; description?: string; status?: string }[] | undefined
): TaskChecklistStep[] {
  if (!Array.isArray(raw)) return [];
  const valid = new Set<TaskStepStatus>(["pending", "in_progress", "done", "skipped", "failed"]);
  const out: TaskChecklistStep[] = [];
  for (const item of raw) {
    const title = String(item?.title ?? item?.description ?? item?.label ?? "").trim();
    if (!title) continue;
    const rawStatus = String(item?.status ?? "pending").toLowerCase();
    const status: TaskStepStatus = valid.has(rawStatus as TaskStepStatus)
      ? (rawStatus as TaskStepStatus)
      : rawStatus === "running" || rawStatus === "waiting"
        ? "in_progress"
        : rawStatus === "error"
          ? "failed"
          : "pending";
    out.push({ title, status });
  }
  return out;
}

// The step list on its own (#1541: background task cards reuse it).
export function ChecklistSteps({ steps, compact = false }: { steps: TaskChecklistStep[]; compact?: boolean }) {
  return (
    <ul className={compact ? "space-y-1.5" : "space-y-2.5"} role="list">
      {steps.map((step, idx) => {
        const textClass =
          step.status === "in_progress"
            ? "text-[var(--mana-text)] font-medium"
            : step.status === "failed"
              ? "text-rose-500"
              : step.status === "skipped"
                ? "text-[var(--mana-muted)]/70 line-through"
                : "text-[var(--mana-muted)]";

        return (
          <li
            key={`${idx}-${step.title}`}
            data-status={step.status}
            className={`flex items-center gap-3 leading-snug ${compact ? "text-[12.5px]" : "text-[13.5px]"}`}
          >
            <StepStatusIcon status={step.status} />
            <span className={textClass}>{step.title}</span>
          </li>
        );
      })}
    </ul>
  );
}

export function TaskProgressCard({ steps }: TaskProgressCardProps) {
  if (!steps.length) return null;

  return (
    <div
      className="w-full max-w-xl rounded-xl border border-[var(--mana-border)] bg-[var(--mana-panel)] px-4 py-3 shadow-sm"
      role="region"
      aria-label="Task progress checklist"
    >
      <ChecklistSteps steps={steps} />
    </div>
  );
}
