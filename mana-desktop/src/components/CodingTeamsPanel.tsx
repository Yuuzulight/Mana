import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { ManaBackendClient } from "../api/backendClient";
import type { CodingAgent, CodingPiece, CodingPiecePlan, CodingTeam } from "../types/codingTeams";

const button = "rounded border border-[var(--mana-border)] bg-[var(--mana-panel2)] px-2 py-1 hover:border-[var(--mana-accent)] disabled:opacity-50";
const field = "w-full rounded border border-[var(--mana-border)] bg-[var(--mana-bg)] px-2 py-1";

const statusLabels: Record<string, string> = {
  awaiting_plan_approval: "Plan ready for review",
  awaiting_cloud_approval: "Waiting for cloud approval",
  partial: "Partially completed",
};

function statusLabel(status: string) {
  return statusLabels[status] ?? status.replace(/_/g, " ");
}

export function CodingTeamsPanel({ client }: { client: ManaBackendClient }) {
  const [teams, setTeams] = useState<CodingTeam[] | null>(null);
  const [agents, setAgents] = useState<CodingAgent[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [projectPath, setProjectPath] = useState("");
  const [goal, setGoal] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const mutationVersion = useRef(0);
  const mutationPending = useRef(false);
  const selected = teams?.find((team) => team.id === selectedId) ?? teams?.[0];
  const titleId = useId();

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      const version = mutationVersion.current;
      try {
        const next = await client.listCodingTeams();
        if (active && !mutationPending.current && version === mutationVersion.current) {
          setTeams(next);
          setConnectionError("");
        }
      } catch (reason) {
        if (active && version === mutationVersion.current) {
          setConnectionError(reason instanceof Error ? reason.message : String(reason));
        }
      } finally {
        if (active) timer = setTimeout(refresh, 5000);
      }
    };

    void refresh();
    void client.listCodingAgents().then((next) => {
      if (active) setAgents(next);
    }).catch(() => {
      // The existing agent assignment can still be reviewed and kept.
    });
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [client]);

  const changeTeam = async (action: () => Promise<CodingTeam>, select = false): Promise<boolean> => {
    if (mutationPending.current) return false;
    mutationPending.current = true;
    mutationVersion.current++;
    setBusy(true);
    setError("");
    try {
      const updated = await action();
      if (select) setSelectedId(updated.id);
      setConnectionError("");
      setTeams((current) => {
        const list = current ?? [];
        return list.some((team) => team.id === updated.id)
          ? list.map((team) => team.id === updated.id ? updated : team)
          : [updated, ...list];
      });
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      mutationVersion.current++;
      mutationPending.current = false;
      setBusy(false);
    }
  };

  const pickProject = async () => {
    try {
      const path = await openDialog({ directory: true });
      if (typeof path === "string") setProjectPath(path);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  const submitGoal = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!projectPath.trim() || !goal.trim()) return;
    void changeTeam(async () => {
      const team = await client.proposeCodingTeam(goal.trim(), projectPath.trim());
      setGoal("");
      return team;
    }, true);
  };

  return (
    <section aria-labelledby={titleId} className="space-y-2 rounded border border-[var(--mana-border)] p-2">
      <h2 id={titleId} className="font-semibold">Coding teams</h2>
      <form className="space-y-2" onSubmit={submitGoal}>
        <label className="block space-y-1">
          Git project folder
          <input className={field} value={projectPath} onChange={(event) => setProjectPath(event.target.value)} disabled={busy} required />
        </label>
        <button type="button" className={button} disabled={busy} onClick={() => void pickProject()}>Browse folders</button>
        <label className="block space-y-1">
          Goal
          <textarea value={goal} className={field} rows={3} onChange={(event) => setGoal(event.target.value)} disabled={busy} required />
        </label>
        <button type="submit" className={button} disabled={busy || !projectPath.trim() || !goal.trim()}>Draft team plan</button>
      </form>
      {teams?.length === 0 && <p className="text-[var(--mana-muted)]">No coding teams yet.</p>}
      {teams && teams.length > 1 && (
        <label className="block space-y-1">
          Team
          <select className={field} value={selected?.id ?? ""} onChange={(event) => { setSelectedId(event.target.value); setError(""); }}>
            {teams.map((team) => <option key={team.id} value={team.id}>{team.goal} · {statusLabel(team.status)}</option>)}
          </select>
        </label>
      )}
      {selected && (
        <TeamDetails key={selected.id} team={selected} agents={agents} busy={busy}
          onEdit={(pieces) => void changeTeam(() => client.editCodingTeam(selected.id, pieces))}
          onApprove={(cloudAgents) => void changeTeam(() => client.approveCodingTeam(selected.id, cloudAgents))}
          onStop={(pieceId) => void changeTeam(() => client.stopCodingPiece(selected.id, pieceId))}
          onRedirect={(pieceId, guidance) => changeTeam(() => client.redirectCodingPiece(selected.id, pieceId, guidance))}
          onCancel={() => void changeTeam(() => client.cancelCodingTeam(selected.id))}
        />
      )}
      {connectionError && <p role="alert" className="text-[var(--mana-warn)]">Could not load coding teams. {connectionError}</p>}
      {error && <p role="alert" className="text-[var(--mana-warn)]">{error}</p>}
    </section>
  );
}

interface TeamDetailsProps {
  team: CodingTeam;
  agents: CodingAgent[];
  busy: boolean;
  onEdit: (pieces: CodingPiecePlan[]) => void;
  onApprove: (cloudAgents: string[]) => void;
  onStop: (pieceId: string) => void;
  onRedirect: (pieceId: string, guidance: string) => Promise<boolean>;
  onCancel: () => void;
}

function TeamDetails({ team, agents, busy, onEdit, onApprove, onStop, onRedirect, onCancel }: TeamDetailsProps) {
  const planning = team.status === "awaiting_plan_approval" || team.status === "awaiting_cloud_approval";
  const cloudAgents = team.requiredCloudAgents.filter((agent) => team.unapprovedCloudAgents.includes(agent.agentId));
  const running = team.status === "running";

  const editPiece = (event: FormEvent<HTMLFormElement>, piece: CodingPiece) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const task = String(data.get("task") ?? "").trim();
    const agentId = String(data.get("agent") ?? "");
    const expectedFiles = String(data.get("files") ?? "").split("\n").map((file) => file.trim()).filter(Boolean);
    if (!task || !agentId) return;
    const pieces = team.pieces.map((item): CodingPiecePlan => ({
      id: item.id,
      title: item.title,
      task: item.id === piece.id ? task : item.task,
      agentId: item.id === piece.id ? agentId : item.agentId,
      expectedFiles: item.id === piece.id ? expectedFiles : item.expectedFiles,
      dependsOn: item.dependsOn,
    }));
    onEdit(pieces);
  };

  return (
    <div className="space-y-2 border-t border-[var(--mana-border)] pt-2">
      <h3 className="font-semibold break-words">{team.goal}</h3>
      <div className="truncate text-[var(--mana-muted)]" title={team.projectPath}>{team.projectPath}</div>
      <p role="status" className="capitalize">{statusLabel(team.status)}</p>
      <ul className="space-y-1">
        {team.pieces.map((piece) => {
          const latest = piece.progress[piece.progress.length - 1];
          return <li key={piece.id} className="space-y-1 rounded bg-[var(--mana-panel)] p-2">
            <h4 className="font-medium">{piece.title}</h4>
            <div className="capitalize text-[var(--mana-muted)]">
              {piece.agentName} · {piece.stopping ? "stopping" : statusLabel(piece.status)}
            </div>
            <p className="whitespace-pre-wrap break-words">{piece.task}</p>
            {piece.status === "running" && latest && (
              <div className="text-[var(--mana-muted)]">
                <p className="break-words">{latest.message || statusLabel(latest.stage)}</p>
                {latest.percent !== null && (
                  <progress max={100} value={latest.percent} aria-label={`Progress for ${piece.title}`} className="w-full" />
                )}
              </div>
            )}
            {piece.redirectGuidance && <p className="break-words">Latest guidance · {piece.redirectGuidance}</p>}
            {piece.summary && <p>{piece.summary}</p>}
            {piece.error && <p className="text-[var(--mana-warn)]">{piece.error}</p>}
            {piece.changedFiles.length > 0 && <p className="break-words">{piece.changedFiles.join(", ")}</p>}
            {planning && (
              <details key={JSON.stringify([piece.task, piece.agentId, piece.expectedFiles])}>
                <summary className="cursor-pointer">Edit assignment</summary>
                <form className="space-y-1" onSubmit={(event) => editPiece(event, piece)}>
                  <label className="block">Task<textarea className={field} name="task" defaultValue={piece.task} required /></label>
                  <label className="block">Agent
                    <select className={field} name="agent" defaultValue={piece.agentId}>
                      {!agents.some((agent) => agent.id === piece.agentId) && (
                        <option value={piece.agentId}>{piece.agentName}</option>
                      )}
                      {agents.map((agent) => (
                        <option key={agent.id} value={agent.id} disabled={!agent.available && agent.id !== piece.agentId}>
                          {agent.name}{agent.available ? "" : " (unavailable)"}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block">Expected files, one path per line
                    <textarea className={field} name="files" defaultValue={piece.expectedFiles.join("\n")} />
                  </label>
                  <button type="submit" className={button} disabled={busy}>Save assignment</button>
                </form>
              </details>
            )}
            {running && !piece.stopping && ["queued", "running"].includes(piece.status) && (
              <PieceControls piece={piece} busy={busy} onStop={onStop} onRedirect={onRedirect} />
            )}
          </li>;
        })}
      </ul>
      {team.fileConflicts.map((conflict) => (
        <p key={`${conflict.pieceA}-${conflict.pieceB}`} className="break-words text-[var(--mana-muted)]">
          {conflict.resolution === "serialized" ? "Assignments run in sequence" : "Overlapping assignments"} · {conflict.files.join(", ")}
        </p>
      ))}
      {planning && (
        cloudAgents.length > 0 ? (
          <div className="space-y-1">
            <p>Cloud agents receive their assigned tasks and can read the project files they need.</p>
            <button type="button" className={button} disabled={busy}
              onClick={() => onApprove(cloudAgents.map((agent) => agent.agentId))}>
              Approve plan and allow {cloudAgents.map((agent) => agent.agentName).join(", ")}
            </button>
          </div>
        ) : (
          <button type="button" className={button} disabled={busy} onClick={() => onApprove([])}>Approve plan and start</button>
        )
      )}
      {(planning || running) && (
        <button type="button" className={button} disabled={busy} onClick={onCancel}>Cancel team</button>
      )}
      {team.combinedReview && (
        <div className="space-y-1">
          <h4 className="font-semibold">Combined review</h4>
          <p>{team.combinedReview.summary}</p>
          {team.combinedReview.overlappingChangedFiles.map(({ file }) => (
            <p key={file} className="break-words text-[var(--mana-warn)]">Changed by multiple assignments · {file}</p>
          ))}
          {team.combinedReview.pendingReviews.map((review) => (
            <details key={review.id}>
              <summary className="cursor-pointer break-words">{review.relativePath}</summary>
              {review.diff ? <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{review.diff}</pre>
                : <p className="text-[var(--mana-muted)]">No text diff available.</p>}
            </details>
          ))}
        </div>
      )}
    </div>
  );
}

function PieceControls({ piece, busy, onStop, onRedirect }: {
  piece: CodingPiece;
  busy: boolean;
  onStop: (pieceId: string) => void;
  onRedirect: (pieceId: string, guidance: string) => Promise<boolean>;
}) {
  const [guidance, setGuidance] = useState("");
  return (
    <>
      <button type="button" className={button} aria-label={`Stop assignment ${piece.title}`} disabled={busy} onClick={() => onStop(piece.id)}>
        Stop assignment
      </button>
      <details>
        <summary className="cursor-pointer">Redirect assignment</summary>
        <form className="space-y-1" onSubmit={async (event) => {
          event.preventDefault();
          if (guidance.trim() && await onRedirect(piece.id, guidance.trim())) setGuidance("");
        }}>
          <label className="block">New guidance
            <textarea className={field} value={guidance} onChange={(event) => setGuidance(event.target.value)} disabled={busy} required />
          </label>
          <button type="submit" className={button} disabled={busy || !guidance.trim()}>Send guidance</button>
        </form>
      </details>
    </>
  );
}
