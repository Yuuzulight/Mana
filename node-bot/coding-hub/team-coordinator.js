const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { validateSafeRunId, validateSafeRef } = require("./worktree-manager");
const { assertSafeProjectPath } = require("./preferences-store");
const {
  createTeamPlanner,
  detectAndResolveFileConflicts,
} = require("./team-planner");
const { createTeamScheduler } = require("./team-scheduler");

const MAX_RETAINED_TEAMS = 100;

function createHttpError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function makeWorktreeRunId(teamId, pieceId, attempt) {
  const t = String(teamId || "team").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24);
  const p = String(pieceId || "piece").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24);
  const rand = crypto.randomUUID().slice(0, 6);
  return validateSafeRunId(`${t}-${p}-a${attempt}-${rand}`);
}

function defaultVerifyTeamCompletion({ goal, pieces }) {
  const failed = pieces.filter((p) => p.status === "failed");
  const stopped = pieces.filter((p) => p.status === "stopped" || p.status === "cancelled");
  const skipped = pieces.filter((p) => p.status === "skipped");
  const completed = pieces.filter((p) => p.status === "completed");

  const missing = [];
  for (const p of failed) {
    missing.push(`Piece "${p.title}" (${p.id}) failed: ${p.error || "unknown error"}`);
  }
  for (const p of stopped) {
    missing.push(`Piece "${p.title}" (${p.id}) was stopped before completion`);
  }
  for (const p of skipped) {
    missing.push(`Piece "${p.title}" (${p.id}) was skipped (${p.error || "blocked"})`);
  }

  const verified = missing.length === 0 && completed.length === pieces.length;
  const summary = verified
    ? `All ${completed.length} piece(s) completed for goal: ${goal}`
    : `${completed.length}/${pieces.length} piece(s) completed; ${missing.length} incomplete`;

  return {
    verified,
    complete: verified,
    missing,
    summary,
  };
}

function buildCombinedReview(team, completionCheck, now) {
  const pieceSummaries = team.pieces.map((p) => {
    const failed = p.status === "failed";
    const stopped = p.status === "stopped" || p.status === "cancelled";
    const skipped = p.status === "skipped";
    const files = Array.isArray(p.changedFiles) ? [...p.changedFiles] : [];
    const proposals = Array.isArray(p.proposals) ? p.proposals : [];
    const pendingReviews = Array.isArray(p.pendingReviews) ? p.pendingReviews : [];
    return {
      id: p.id,
      title: p.title,
      agentId: p.agentId,
      status: p.status,
      failed,
      stopped,
      skipped,
      error: p.error || null,
      summary: p.summary || null,
      files,
      changesCount: p.changesSummary?.total ?? pendingReviews.length,
      proposalsCount: proposals.length,
      pendingReviewsCount: pendingReviews.length,
    };
  });

  const succeededPieces = pieceSummaries.filter((p) => p.status === "completed");
  const failedPieces = pieceSummaries.filter((p) => p.failed);
  const stoppedPieces = pieceSummaries.filter((p) => p.stopped);
  const skippedPieces = pieceSummaries.filter((p) => p.skipped);

  const proposals = [];
  const pendingReviews = [];
  const fileOwners = new Map();

  for (const piece of team.pieces) {
    if (piece.status !== "completed") continue;
    for (const proposal of piece.proposals || []) {
      proposals.push({ ...proposal, pieceId: piece.id, teamId: team.id });
    }
    for (const review of piece.pendingReviews || []) {
      pendingReviews.push({ ...review, pieceId: piece.id, teamId: team.id });
      const rel = review.relativePath;
      if (rel) {
        if (!fileOwners.has(rel)) fileOwners.set(rel, new Set());
        fileOwners.get(rel).add(piece.id);
      }
    }
  }

  const overlappingChangedFiles = [...fileOwners.entries()]
    .filter(([, owners]) => owners.size > 1)
    .map(([file, owners]) => ({ file, pieceIds: [...owners] }));

  let status = "ready_for_review";
  if (succeededPieces.length === 0) {
    status = "failed";
  } else if (failedPieces.length > 0 || stoppedPieces.length > 0 || skippedPieces.length > 0) {
    status = "partial_review";
  } else if (pendingReviews.length === 0 && proposals.length === 0) {
    status = "no_changes";
  }

  return {
    teamId: team.id,
    goal: team.goal,
    createdAt: now().toISOString(),
    status,
    summary: completionCheck.summary,
    completionCheck,
    pieces: pieceSummaries,
    succeededPieces,
    failedPieces,
    stoppedPieces,
    skippedPieces,
    proposals,
    pendingReviews,
    overlappingChangedFiles,
    realBranchUntouched: true,
  };
}

function createTeamCoordinator(options = {}) {
  const codingHub = options.codingHub;
  if (!codingHub) {
    throw new Error("codingHub is required for createTeamCoordinator");
  }

  const now = typeof options.now === "function" ? options.now : () => new Date();
  const planner =
    options.planner ||
    createTeamPlanner({
      splitGoalFn: options.splitGoalFn,
      maxPieces: options.maxPieces,
    });
  const scheduler =
    options.scheduler ||
    createTeamScheduler({
      maxConcurrent: options.maxConcurrent,
      maxLocalConcurrent: options.maxLocalConcurrent,
      now,
    });
  const verifyGoalFn = typeof options.verifyGoalFn === "function" ? options.verifyGoalFn : null;

  const teams = new Map();
  const activeHandles = new Map();
  const activePieceActivities = new Map();

  function trimTeamsIfNeeded() {
    while (teams.size > MAX_RETAINED_TEAMS) {
      const oldestKey = teams.keys().next().value;
      if (!oldestKey) break;
      const oldest = teams.get(oldestKey);
      if (
        oldest &&
        (oldest.status === "running" ||
          oldest.status === "awaiting_plan_approval" ||
          oldest.status === "awaiting_cloud_approval")
      ) {
        break;
      }
      teams.delete(oldestKey);
    }
  }

  function verifyGitProjectPath(dirPath) {
    return new Promise((resolve, reject) => {
      execFile(
        "git",
        ["-C", dirPath, "rev-parse", "--show-toplevel"],
        { shell: false, windowsHide: true },
        (error, stdout) => {
          if (error) {
            return reject(
              createHttpError("projectPath does not exist or is not a git repository", 400),
            );
          }
          const top = String(stdout || "").trim();
          resolve(top ? path.resolve(top) : dirPath);
        },
      );
    });
  }

  async function resolveProjectPath(projectPath) {
    const zed =
      typeof codingHub.getZedIntegration === "function" ? codingHub.getZedIntegration() : null;
    const raw = projectPath || zed?.getWorkspace?.()?.path;
    if (!raw || typeof raw !== "string") {
      throw createHttpError("projectPath is required", 400);
    }
    const safeRaw = assertSafeProjectPath(raw);
    const resolved = path.resolve(safeRaw);
    await verifyGitProjectPath(resolved);
    return resolved;
  }

  function enrichPieceWithAdapter(piece, status = "awaiting_plan_approval") {
    const adapter = codingHub.agentRegistry.get(piece.agentId);
    if (!adapter) {
      throw createHttpError(`Unknown coding agent "${piece.agentId}" for piece "${piece.id}"`, 400);
    }
    const isCloud = adapter.kind === "cloud";
    return {
      ...piece,
      agentId: adapter.id,
      agentName: adapter.name,
      agentKind: adapter.kind,
      requiresCloudApproval: isCloud,
      approvedCloud: Boolean(piece.approvedCloud),
      status,
      progress: [],
      redirects: [],
      proposals: [],
      pendingReviews: [],
      changedFiles: [],
      changesSummary: null,
      summary: null,
      output: null,
      error: null,
      startedAt: null,
      endedAt: null,
    };
  }

  function computeRequiredCloudAgents(pieces) {
    const byAgent = new Map();
    for (const piece of pieces) {
      if (piece.agentKind !== "cloud") continue;
      if (!byAgent.has(piece.agentId)) {
        byAgent.set(piece.agentId, {
          agentId: piece.agentId,
          agentName: piece.agentName,
          pieceIds: [],
        });
      }
      byAgent.get(piece.agentId).pieceIds.push(piece.id);
    }
    return [...byAgent.values()];
  }

  async function proposePlan({
    goal,
    projectPath,
    pieces = null,
    baseRef = "HEAD",
    autoSerializeConflicts = true,
  } = {}) {
    const cleanGoal = typeof goal === "string" ? goal.trim() : "";
    if (!cleanGoal) {
      throw createHttpError("goal is required", 400);
    }
    const cleanProjectPath = await resolveProjectPath(projectPath);
    const safeBaseRef = validateSafeRef(baseRef);
    const adapters = codingHub.agentRegistry.list();
    const availableAgentIds = adapters.map((a) => a.id);
    const projectPreference = codingHub.preferencesStore?.get(cleanProjectPath) || null;

    const planned = await planner.propose({
      goal: cleanGoal,
      pieces,
      availableAgentIds,
      defaultAgent: "local",
      projectPreference,
      autoSerializeConflicts: autoSerializeConflicts !== false,
    });

    const enrichedPieces = planned.pieces.map((p) =>
      enrichPieceWithAdapter(p, "awaiting_plan_approval"),
    );
    const requiredCloudAgents = computeRequiredCloudAgents(enrichedPieces);
    const timestamp = now().toISOString();

    const team = {
      id: `team-${crypto.randomUUID().slice(0, 12)}`,
      goal: cleanGoal,
      projectPath: cleanProjectPath,
      baseRef: safeBaseRef,
      autoSerializeConflicts: autoSerializeConflicts !== false,
      status: "awaiting_plan_approval",
      pieces: enrichedPieces,
      fileConflicts: planned.fileConflicts,
      hasFileConflicts: planned.hasFileConflicts,
      conflictPolicy: planned.conflictPolicy,
      requiredCloudAgents,
      unapprovedCloudAgents: requiredCloudAgents.map((a) => a.agentId),
      approvedCloudAgents: [],
      cloudConsentMessage: requiredCloudAgents.length
        ? `Cloud agent approval required before starting: ${requiredCloudAgents.map((a) => a.agentName).join(", ")}`
        : null,
      completionCheck: null,
      combinedReview: null,
      schedulerStats: null,
      cancelRequested: false,
      createdAt: timestamp,
      updatedAt: timestamp,
      approvedAt: null,
      startedAt: null,
      endedAt: null,
    };

    teams.set(team.id, team);
    trimTeamsIfNeeded();
    return team;
  }

  function getTeamOrThrow(teamId) {
    const safeId = validateSafeRunId(teamId);
    const team = teams.get(safeId);
    if (!team) {
      throw createHttpError("coding hub team not found", 404);
    }
    return team;
  }

  function updatePlan(teamId, { pieces, autoSerializeConflicts } = {}) {
    const team = getTeamOrThrow(teamId);
    if (team.status !== "awaiting_plan_approval" && team.status !== "awaiting_cloud_approval") {
      throw createHttpError(
        `Team ${team.id} plan cannot be updated once status is ${team.status}`,
        409,
      );
    }

    const useAutoSerialize =
      autoSerializeConflicts !== undefined
        ? autoSerializeConflicts !== false
        : team.autoSerializeConflicts;

    const adapters = codingHub.agentRegistry.list();
    const availableAgentIds = adapters.map((a) => a.id);
    const projectPreference = codingHub.preferencesStore?.get(team.projectPath) || null;

    let planned;
    if (pieces !== undefined) {
      planned = planner.replan({
        pieces,
        availableAgentIds,
        defaultAgent: "local",
        projectPreference,
        autoSerializeConflicts: useAutoSerialize,
      });
    } else {
      planned = detectAndResolveFileConflicts(team.pieces, {
        autoSerialize: useAutoSerialize,
      });
    }

    const enrichedPieces = planned.pieces.map((p) =>
      enrichPieceWithAdapter(p, "awaiting_plan_approval"),
    );
    const requiredCloudAgents = computeRequiredCloudAgents(enrichedPieces);

    team.autoSerializeConflicts = useAutoSerialize;
    team.pieces = enrichedPieces;
    team.fileConflicts = planned.fileConflicts;
    team.hasFileConflicts = planned.hasFileConflicts;
    team.conflictPolicy = planned.conflictPolicy;
    team.requiredCloudAgents = requiredCloudAgents;
    team.unapprovedCloudAgents = requiredCloudAgents.map((a) => a.agentId);
    team.cloudConsentMessage = requiredCloudAgents.length
      ? `Cloud agent approval required before starting: ${requiredCloudAgents.map((a) => a.agentName).join(", ")}`
      : null;
    team.status = "awaiting_plan_approval";
    team.updatedAt = now().toISOString();

    return team;
  }

  function emitTray(team, piece, { working, message }) {
    if (typeof codingHub.notifyTray !== "function") return;
    try {
      const res = codingHub.notifyTray({
        type: "coding-hub",
        teamId: team.id,
        pieceId: piece.id,
        state: working ? "working" : piece.status,
        working: Boolean(working),
        agentId: piece.agentId,
        agentName: piece.agentName,
        title: working ? `${piece.agentName}: ${piece.title}` : `${piece.title} ${piece.status}`,
        text: message || piece.task,
        at: now().toISOString(),
      });
      if (res && typeof res.catch === "function") res.catch(() => {});
    } catch {
      // Best-effort tray notification
    }
  }

  async function executePieceInTeam(team, piece, ctx, handleRef) {
    const adapter = codingHub.agentRegistry.get(piece.agentId);
    if (!adapter) {
      throw new Error(`Unknown coding agent: ${piece.agentId}`);
    }

    const worktreeRunId = makeWorktreeRunId(team.id, piece.id, ctx.attempt);
    const activityKey = `${team.id}:${piece.id}`;
    const agentActivity = codingHub.agentActivity || null;

    let worktree = null;
    let activityRun = null;

    try {
      if (agentActivity) {
        activityRun = agentActivity.start({
          model: adapter.id,
          teamId: team.id,
          pieceId: piece.id,
          title: piece.title,
          agentId: adapter.id,
          status: "running",
          onStop: () => {
            handleRef.current?.stop(piece.id);
          },
        });
        activePieceActivities.set(activityKey, activityRun);
        agentActivity.toolStarted(activityRun, `coding_hub:${adapter.id}`, {
          description: `${piece.title}: ${ctx.task.slice(0, 100)}`,
        });
      }

      emitTray(team, piece, {
        working: true,
        message: `Starting ${piece.title} (${adapter.name})...`,
      });

      worktree = await codingHub.worktreeManager.createWorktree({
        repoPath: team.projectPath,
        baseRef: team.baseRef,
        runId: worktreeRunId,
      });

      if (ctx.signal.aborted) {
        return { ok: false, cancelled: true, error: "Cancelled" };
      }

      const result = await adapter.run({
        task: ctx.task,
        worktreePath: worktree.worktreePath,
        signal: ctx.signal,
        getGuidance: ctx.getGuidance,
        onRedirect: ctx.onRedirect,
        onProgress: (event = {}) => {
          const entry = {
            at: now().toISOString(),
            stage: String(event.stage || "progress"),
            message: String(event.message || "").trim(),
            percent: Number.isFinite(Number(event.percent)) ? Number(event.percent) : null,
          };
          piece.progress.push(entry);
          if (piece.progress.length > 100) piece.progress.shift();

          if (agentActivity && activityRun) {
            agentActivity.setPlanSteps(activityRun, [
              {
                title: entry.message || `${piece.title}: ${entry.stage}`,
                status: entry.stage === "finished" ? "done" : "in_progress",
              },
            ]);
          }
          if (entry.message) {
            emitTray(team, piece, { working: true, message: entry.message });
          }
        },
      });

      if (ctx.signal.aborted || result?.cancelled) {
        return { ok: false, cancelled: true, error: "Cancelled" };
      }

      if (result?.ok === false) {
        throw new Error(result.error || `${adapter.name} failed`);
      }

      const collected = await codingHub.worktreeManager.collectWorktreeChanges({
        worktreePath: worktree.worktreePath,
        baseCommit: worktree.baseCommit,
      });

      const converted = codingHub.convertChangesToPendingReviews(
        {
          id: worktreeRunId,
          projectPath: team.projectPath,
          agentName: adapter.name,
          task: `[${piece.title}] ${ctx.task}`,
        },
        collected,
      );

      piece.changesSummary = collected.summary;
      piece.changedFiles = collected.changes.map((c) => c.relativePath);
      piece.proposals = converted.proposals || [];
      piece.pendingReviews = converted.reviews || [];
      piece.output = result?.output || "";
      piece.summary =
        result?.summary ||
        `${adapter.name} completed (${collected.summary.total} file(s) changed)`;

      if (agentActivity && activityRun) {
        agentActivity.update?.(activityRun, { status: "completed" });
        agentActivity.toolEnded(activityRun, `coding_hub:${adapter.id}`, {
          ok: true,
          result: piece.summary,
        });
      }
      emitTray(team, piece, { working: false, message: piece.summary });

      return {
        ok: true,
        summary: piece.summary,
        changesSummary: piece.changesSummary,
      };
    } catch (error) {
      const msg = error?.message || String(error);
      if (agentActivity && activityRun) {
        agentActivity.update?.(activityRun, {
          status: ctx.signal.aborted ? "stopped" : "failed",
        });
        agentActivity.toolEnded(activityRun, `coding_hub:${adapter.id}`, {
          ok: false,
          result: msg,
        });
      }
      emitTray(team, piece, { working: false, message: msg });
      throw error;
    } finally {
      activePieceActivities.delete(activityKey);
      if (agentActivity && activityRun) {
        agentActivity.finish(activityRun);
      }
      if (worktree?.worktreePath) {
        await codingHub.worktreeManager
          .cleanupWorktree({
            repoPath: team.projectPath,
            worktreePath: worktree.worktreePath,
          })
          .catch(() => {});
      }
    }
  }

  async function finalizeTeam(team, scheduledResult) {
    team.pieces = team.pieces.map((existing) => {
      const updated = scheduledResult.pieces.find((p) => p.id === existing.id);
      if (!updated) return existing;
      return {
        ...existing,
        status: updated.status,
        effectiveTask: updated.effectiveTask,
        redirects: updated.redirects,
        redirectGuidance: updated.redirectGuidance,
        stopping: false,
        stopped: updated.stopped,
        skipped: updated.skipped,
        blockedBy: updated.blockedBy,
        startedAt: updated.startedAt,
        endedAt: updated.endedAt,
        error: updated.error,
        progress: updated.progress ?? existing.progress,
        changesSummary: updated.changesSummary ?? existing.changesSummary,
        changedFiles: updated.changedFiles ?? existing.changedFiles,
        proposals: updated.proposals ?? existing.proposals,
        pendingReviews: updated.pendingReviews ?? existing.pendingReviews,
        summary: updated.summary ?? existing.summary,
        output: updated.output ?? existing.output,
      };
    });
    team.schedulerStats = scheduledResult.stats;

    let completionCheck = defaultVerifyTeamCompletion({
      goal: team.goal,
      pieces: team.pieces,
    });

    if (verifyGoalFn) {
      try {
        const customCheck = await verifyGoalFn({
          team,
          goal: team.goal,
          pieces: team.pieces,
          defaultCheck: completionCheck,
        });
        if (customCheck && typeof customCheck === "object") {
          const mergedMissing = [
            ...new Set([
              ...completionCheck.missing,
              ...(Array.isArray(customCheck.missing)
                ? customCheck.missing.map((m) => String(m).trim()).filter(Boolean)
                : []),
            ]),
          ];
          const verified =
            completionCheck.verified &&
            customCheck.complete !== false &&
            customCheck.verified !== false &&
            mergedMissing.length === 0;
          completionCheck = {
            verified,
            complete: verified,
            missing: mergedMissing,
            summary: customCheck.summary || completionCheck.summary,
          };
        }
      } catch {
        // Keep deterministic fallback completionCheck if custom verifier fails
      }
    }

    team.completionCheck = completionCheck;
    team.combinedReview = buildCombinedReview(team, completionCheck, now);

    const succeededCount = team.pieces.filter((p) => p.status === "completed").length;
    if (team.cancelRequested) {
      team.status = "cancelled";
    } else if (succeededCount === team.pieces.length) {
      team.status = "completed";
    } else if (succeededCount > 0) {
      team.status = "partial";
    } else {
      team.status = "failed";
    }
    team.endedAt = now().toISOString();
    team.updatedAt = team.endedAt;
    activeHandles.delete(team.id);
    return team;
  }

  async function approvePlan(
    teamId,
    { approvedCloudAgents = [], approvedCloud = false, background = false } = {},
  ) {
    const team = getTeamOrThrow(teamId);
    if (team.status !== "awaiting_plan_approval" && team.status !== "awaiting_cloud_approval") {
      throw createHttpError(
        `Team ${team.id} is not awaiting approval (status: ${team.status})`,
        409,
      );
    }

    const approvedSet = new Set(
      (Array.isArray(approvedCloudAgents) ? approvedCloudAgents : [])
        .map((id) => String(id || "").trim().toLowerCase())
        .filter(Boolean),
    );
    for (const existing of team.approvedCloudAgents || []) {
      approvedSet.add(String(existing).toLowerCase());
    }

    const unapproved = [];
    for (const piece of team.pieces) {
      if (piece.agentKind !== "cloud") continue;
      const pieceConsented =
        approvedCloud === true || piece.approvedCloud === true || approvedSet.has(piece.agentId);
      if (!pieceConsented && !unapproved.includes(piece.agentId)) {
        unapproved.push(piece.agentId);
      }
    }

    team.approvedCloudAgents = [...approvedSet];
    if (unapproved.length > 0) {
      team.status = "awaiting_cloud_approval";
      team.unapprovedCloudAgents = unapproved;
      team.cloudConsentMessage = `Explicit cloud consent is required before running: ${unapproved.join(", ")}`;
      team.updatedAt = now().toISOString();
      return team;
    }

    for (const piece of team.pieces) {
      if (piece.agentKind === "cloud") {
        piece.approvedCloud = true;
        piece.requiresCloudApproval = false;
      }
      piece.status = "queued";
    }

    team.unapprovedCloudAgents = [];
    team.cloudConsentMessage = null;
    team.status = "running";
    team.approvedAt = now().toISOString();
    team.startedAt = team.approvedAt;
    team.updatedAt = team.approvedAt;

    const handleRef = { current: null };
    const schedHandle = scheduler.start(
      team.pieces,
      (piece, ctx) => executePieceInTeam(team, piece, ctx, handleRef),
      {
        onPieceChange: (updatedPiece) => {
          const target = team.pieces.find((p) => p.id === updatedPiece.id);
          if (target) {
            target.status = updatedPiece.status;
            target.stopping = updatedPiece.stopping;
            target.stopped = updatedPiece.stopped;
            target.skipped = updatedPiece.skipped;
            target.blockedBy = updatedPiece.blockedBy;
            target.redirects = updatedPiece.redirects;
            target.redirectGuidance = updatedPiece.redirectGuidance;
            target.startedAt = updatedPiece.startedAt;
            target.endedAt = updatedPiece.endedAt;
            target.error = updatedPiece.error;
          }
          const activityRun = activePieceActivities.get(`${team.id}:${updatedPiece.id}`);
          if (activityRun && codingHub.agentActivity?.update) {
            codingHub.agentActivity.update(activityRun, {
              status: updatedPiece.status,
              stopping: updatedPiece.stopping,
            });
          }
        },
      },
    );
    handleRef.current = schedHandle;

    const completionPromise = schedHandle.promise.then((res) => finalizeTeam(team, res));
    activeHandles.set(team.id, {
      scheduler: schedHandle,
      promise: completionPromise,
    });

    if (background) {
      return team;
    }
    return completionPromise;
  }

  async function stopPiece(teamId, pieceId) {
    const team = getTeamOrThrow(teamId);
    const safePieceId = validateSafeRunId(pieceId);
    const piece = team.pieces.find((p) => p.id === safePieceId);
    if (!piece) {
      throw createHttpError(`Piece "${safePieceId}" not found in team "${team.id}"`, 404);
    }

    const active = activeHandles.get(team.id);
    if (!active) {
      throw createHttpError(`Team "${team.id}" is not running (status: ${team.status})`, 409);
    }

    const res = active.scheduler.stop(safePieceId);
    if (res.notFound) {
      throw createHttpError(res.reason, 404);
    }
    if (res.alreadyFinished) {
      throw createHttpError(res.reason, 409);
    }

    const activityRun = activePieceActivities.get(`${team.id}:${safePieceId}`);
    if (activityRun && codingHub.agentActivity?.update) {
      codingHub.agentActivity.update(activityRun, { status: "stopping", stopping: true });
    }
    team.updatedAt = now().toISOString();
    return { team, piece };
  }

  async function redirectPiece(teamId, pieceId, guidance) {
    const team = getTeamOrThrow(teamId);
    const safePieceId = validateSafeRunId(pieceId);
    const cleanGuidance = typeof guidance === "string" ? guidance.trim() : "";
    if (!cleanGuidance) {
      throw createHttpError("guidance is required", 400);
    }
    const piece = team.pieces.find((p) => p.id === safePieceId);
    if (!piece) {
      throw createHttpError(`Piece "${safePieceId}" not found in team "${team.id}"`, 404);
    }

    const active = activeHandles.get(team.id);
    if (!active) {
      throw createHttpError(
        `Team "${team.id}" is not running (status: ${team.status}); edit plan before approval instead`,
        409,
      );
    }

    const res = active.scheduler.redirect(safePieceId, cleanGuidance);
    if (res.notFound) {
      throw createHttpError(res.reason, 404);
    }
    if (res.alreadyFinished || !res.ok) {
      throw createHttpError(res.reason || "Unable to redirect piece", 409);
    }

    const activityRun = activePieceActivities.get(`${team.id}:${safePieceId}`);
    if (activityRun && codingHub.agentActivity?.update) {
      codingHub.agentActivity.update(activityRun, { status: "redirected" });
    }
    team.updatedAt = now().toISOString();
    return { team, piece, mode: res.mode };
  }

  async function cancelTeam(teamId) {
    const team = getTeamOrThrow(teamId);
    if (team.status === "awaiting_plan_approval" || team.status === "awaiting_cloud_approval") {
      team.cancelRequested = true;
      const endedAt = now().toISOString();
      for (const piece of team.pieces) {
        piece.status = "cancelled";
        piece.endedAt = endedAt;
        piece.error = "Cancelled by user";
      }
      const completionCheck = defaultVerifyTeamCompletion({
        goal: team.goal,
        pieces: team.pieces,
      });
      team.completionCheck = completionCheck;
      team.combinedReview = buildCombinedReview(team, completionCheck, now);
      team.status = "cancelled";
      team.endedAt = endedAt;
      team.updatedAt = endedAt;
      return team;
    }

    const active = activeHandles.get(team.id);
    if (team.status === "running" && active) {
      team.cancelRequested = true;
      active.scheduler.cancelAll();
      await active.promise;
    }
    return team;
  }

  function getTeam(teamId) {
    const safeId = validateSafeRunId(teamId);
    return teams.get(safeId) || null;
  }

  function listTeams() {
    return [...teams.values()].reverse();
  }

  return {
    proposePlan,
    updatePlan,
    approvePlan,
    stopPiece,
    redirectPiece,
    cancelTeam,
    getTeam,
    listTeams,
  };
}

module.exports = {
  createTeamCoordinator,
  defaultVerifyTeamCompletion,
  buildCombinedReview,
};
