import { useEffect, useState } from "react";
import { ListTodo, Check, X, GitPullRequest, RefreshCw } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";

interface TasksAndProposalsPanelProps {
  client: ManaBackendClient;
}

export function TasksAndProposalsPanel({ client }: TasksAndProposalsPanelProps) {
  const [tasks, setTasks] = useState<Record<string, unknown>[]>([]);
  const [approvals, setApprovals] = useState<Record<string, unknown>[]>([]);
  const [proposals, setProposals] = useState<Record<string, unknown>[]>([]);

  const refresh = async () => {
    const [t, a, p] = await Promise.allSettled([
      client.getBackgroundTasks(),
      client.getApprovals(),
      client.getEditorProposals(),
    ]);
    if (t.status === "fulfilled") setTasks(t.value.tasks ?? []);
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
        <div className="font-medium text-[var(--mana-muted)]">Background Tasks ({tasks.length})</div>
        {tasks.map((t, i) => (
          <div key={String(t.id ?? i)} className="p-2 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]">
            <div className="flex justify-between">
              <span className="font-medium truncate">{String(t.title ?? t.id ?? "Task")}</span>
              <span className="text-[10px] text-[var(--mana-muted)]">{String(t.status ?? "")}</span>
            </div>
          </div>
        ))}
        {tasks.length === 0 && <div className="text-[var(--mana-muted)]">No active background tasks.</div>}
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
