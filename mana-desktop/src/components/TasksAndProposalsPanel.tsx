import { useCallback, useEffect, useId, useState } from "react";
import { ListTodo, Check, X, GitPullRequest, RefreshCw } from "lucide-react";
import type { ManaBackendClient } from "../api/backendClient";
import { refreshBackgroundTasks, useBackgroundTasks } from "../api/backgroundTasks";
import type { AttachmentBatchReport, BackgroundTask } from "../types/mana";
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
  const [taskError, setTaskError] = useState("");
  const onCancel = useCallback((t: BackgroundTask) => {
    setTaskError("");
    void cancelTask(client, t).catch(error => setTaskError(error instanceof Error ? error.message : String(error)));
  }, [client]);
  const onHandoff = useCallback((t: BackgroundTask, note?: string) => void handoffTask(client, t, note), [client]);
  const active = tasks.filter(isActive).sort((a, b) => (a.paused ? 0 : ORDER[a.status]) - (b.paused ? 0 : ORDER[b.status]));
  const scheduled = tasks.filter((t) => !t.paused && (t.status === "scheduled" || t.status === "paused"));
  const reports = tasks.filter(t => t.reportAvailable && t.status === "done").reverse();
  const finished = tasks.filter(t => !t.reportAvailable && (t.status === "done" || t.status === "cancelled")).slice(-5).reverse();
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
        {taskError && <p role="alert" className="text-[var(--mana-warn)]">{taskError}</p>}
        {active.map((t) => (
          <LiveTaskCard key={t.id} task={t} onCancel={onCancel} onHandoff={onHandoff} />
        ))}
        {active.length === 0 && <div className="text-[var(--mana-muted)]">Nothing running right now.</div>}
        {scheduled.length > 0 && <CompactList title="Scheduled" tasks={scheduled} />}
        {finished.length > 0 && <CompactList title="Finished" tasks={finished} />}
      </div>

      {reports.length > 0 && (
        <section aria-label="Local file reports" className="space-y-1.5">
          <h3 className="font-medium text-[var(--mana-muted)]">Local file reports</h3>
          <p className="text-[11px] text-[var(--mana-muted)]">Reports are kept until the local backend restarts. The latest ten analyses are shown.</p>
          {reports.map(task => <BatchReport key={task.id} client={client} task={task} />)}
        </section>
      )}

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

function BatchReport({ client, task }: { client: ManaBackendClient; task: BackgroundTask }) {
  const [report, setReport] = useState<AttachmentBatchReport | null>(null);
  const [opened, setOpened] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const reportId = useId();

  const toggleReport = async () => {
    if (report) {
      setOpened(!opened);
      return;
    }
    setError("");
    setLoading(true);
    try {
      setReport(await client.getAttachmentBatchReport(task.id));
      setOpened(true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };

  return (
    <article className="space-y-1.5 rounded border border-[var(--mana-border)] bg-[var(--mana-panel2)] px-2 py-1.5">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h4 className="font-medium">{task.title}</h4>
          {task.endedAt && <time dateTime={task.endedAt} className="text-[10px] text-[var(--mana-muted)]">
            {new Date(task.endedAt).toLocaleString()}
          </time>}
        </div>
        <button
          type="button"
          disabled={loading}
          aria-expanded={opened}
          aria-controls={reportId}
          className="shrink-0 rounded px-1.5 py-0.5 text-[var(--mana-accent)] hover:bg-[var(--mana-accent)]/10 disabled:opacity-50"
          onClick={() => void toggleReport()}
        >
          {loading ? "Opening report…" : opened ? "Hide report" : "Open report"}
        </button>
      </div>
      {error && <p role="alert" className="text-[var(--mana-warn)]">{error}</p>}
      <div id={reportId} hidden={!opened}>
        {report && (
          <>
            <pre className="whitespace-pre-wrap break-words font-sans leading-relaxed">{report.text}</pre>
            <p className="mt-2 font-medium">Source coverage</p>
            <ol className="list-decimal space-y-0.5 pl-5 text-[var(--mana-muted)]">
              {report.sources.map((source, index) => (
                <li key={index} className="break-words">
                  {source.name}{source.status !== "analyzed" && (
                    <span> · {source.status === "partial" ? "Partially analyzed" : "Could not read or transcribe"}</span>
                  )}
                </li>
              ))}
            </ol>
          </>
        )}
      </div>
    </article>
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
