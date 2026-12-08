import { useCallback, useEffect, useState } from "react";
import { ListTodo, Check, X, GitPullRequest, RefreshCw } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";
import { refreshBackgroundTasks, useBackgroundTasks } from "../api/backgroundTasks";
import type { BackgroundTask } from "../types/mana";
import { CodingTeamsPanel } from "./CodingTeamsPanel";
import { LiveTaskCard, cancelTask, handoffTask } from "./LiveTaskCard";

// #1541: what needs me first, then what's moving; scheduled jobs and finished
// tasks go to compact lists below.
// #491: a task paused for my handoff waits on me, so it sits up top with Hand back.
const ORDER: Record<string, number> = { waiting: 0, failed: 1, running: 2 };
const isActive = (t: BackgroundTask) => t.status in ORDER || Boolean(t.paused);

interface TasksAndProposalsPanelProps {
  client: ManaBackendClient;
}

export function TasksAndProposalsPanel({ client }: TasksAndProposalsPanelProps) {
  const tasks = useBackgroundTasks(client) ?? [];
  const onCancel = useCallback((t: BackgroundTask) => void cancelTask(client, t), [client]);
  const onHandoff = useCallback((t: BackgroundTask, note?: string) => void handoffTask(client, t, note), [client]);
  const active = tasks.filter(isActive).sort((a, b) => (a.paused ? 0 : ORDER[a.status]) - (b.paused ? 0 : ORDER[b.status]));
  const scheduled = tasks.filter((t) => !t.paused && (t.status === "scheduled" || t.status === "paused"));
  const finished = tasks.filter((t) => t.status === "done").slice(-5).reverse();
  const [showCodingTeams, setShowCodingTeams] = useState(false);
  const [approvals, setApprovals] = useState<Record<string, unknown>[]>([]);
  const [proposals, setProposals] = useState<Record<string, unknown>[]>([]);

  const refresh = async () => {
    const [, a, p] = await Promise.allSettled([
      refreshBackgroundTasks(),
      client.getApprovals(),
      client.getEditorProposals(),
    ]);
    if (a.status === "fulfilled") setApprovals(a.value.pending ?? []);
    if (p.status === "fulfilled") setProposals(p.value.proposals ?? []);
  };

  useEffect(() => {
    void refresh();
  }, []);

  return (
    <div className="flex flex-col h-full p-3 space-y-3 text-xs overflow-y-auto">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--mana-text)]">
          <ListTodo className="w-4 h-4 text-[var(--mana-accent)]" />
          <span>Tasks, Approvals &amp; Edits</span>
        </div>
        <button type="button" onClick={() => void refresh()} className="p-1 rounded hover:bg-[var(--mana-panel2)]">
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>

      <button type="button" aria-expanded={showCodingTeams} onClick={() => setShowCodingTeams((open) => !open)}
        className="self-start rounded border border-[var(--mana-border)] px-2 py-1 hover:border-[var(--mana-accent)]">
        {showCodingTeams ? "Hide coding teams" : "Show coding teams"}
      </button>
      {showCodingTeams && <CodingTeamsPanel client={client} />}

      {approvals.length > 0 && (
        <div className="space-y-1.5">
          <div className="font-medium text-[var(--mana-warn)]">Waiting for Approval ({approvals.length})</div>
          {approvals.map((ap, i) => {
            const id = String(ap.id ?? i);
            return (
              <div key={id} className="p-2 rounded bg-[var(--mana-panel2)] border border-[var(--mana-warn)]/40 space-y-1.5">
                <div className="font-medium text-[var(--mana-text)]">{String(ap.tool ?? ap.action ?? "Action")}</div>
                <div className="text-[11px] text-[var(--mana-muted)] break-words">
                  {String(ap.summary ?? ap.description ?? "")}
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      await client.decideApproval(id, true);
                      await refresh();
                    }}
                    className="flex items-center gap-1 px-2 py-1 rounded bg-[var(--mana-green)]/20 text-[var(--mana-green)]"
                  >
                    <Check className="w-3 h-3" /> Approve
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await client.decideApproval(id, false);
                      await refresh();
                    }}
                    className="flex items-center gap-1 px-2 py-1 rounded bg-red-500/20 text-red-400"
                  >
                    <X className="w-3 h-3" /> Deny
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="space-y-1.5">
        <div className="font-medium text-[var(--mana-muted)]">Background Tasks ({active.length} active)</div>
        {active.map((t) => (
          <LiveTaskCard key={t.id} task={t} onCancel={onCancel} onHandoff={onHandoff} />
        ))}
        {active.length === 0 && <div className="text-[var(--mana-muted)]">Nothing running right now.</div>}
        {scheduled.length > 0 && <CompactList title="Scheduled" tasks={scheduled} />}
        {finished.length > 0 && <CompactList title="Finished" tasks={finished} />}
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center gap-1 font-medium text-[var(--mana-muted)]">
          <GitPullRequest className="w-3.5 h-3.5" />
          <span>Editor Diff Proposals ({proposals.length})</span>
        </div>
        {proposals.map((p, i) => (
          <div key={String(p.id ?? i)} className="p-2 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]">
            <div className="font-medium truncate">{String(p.title ?? p.path ?? p.id ?? "Proposal")}</div>
            <div className="text-[11px] text-[var(--mana-muted)]">{String(p.status ?? "pending")}</div>
          </div>
        ))}
        {proposals.length === 0 && <div className="text-[var(--mana-muted)]">No pending edit proposals.</div>}
      </div>
    </div>
  );
}

function CompactList({ title, tasks }: { title: string; tasks: BackgroundTask[] }) {
  return (
    <div className="space-y-1 pt-1">
      <div className="text-[10.5px] uppercase tracking-wide text-[var(--mana-muted)]">{title}</div>
      {tasks.map((t) => (
        <div key={t.id} className="flex justify-between gap-2 rounded px-2 py-1 bg-[var(--mana-panel2)]">
          <span className="truncate">{t.title}</span>
          <span className="shrink-0 text-[10px] text-[var(--mana-muted)]">{t.status}</span>
        </div>
      ))}
    </div>
  );
}
