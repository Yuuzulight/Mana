const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { createWorktreeManager, validateSafeRunId } = require("./worktree-manager");
const { createAgentRegistry } = require("./agent-adapters");
const {
  evaluateHandoffHeuristics,
  selectAgentAndConsent,
} = require("./handoff-policy");
const {
  createPreferencesStore,
  normalizeProjectPath,
} = require("./preferences-store");
const { isInsideRoot } = require("../acp-path-guard");
const { protectedPathFor } = require("../protected-paths");

function reviewTarget(projectPath, relativePath) {
  const target = path.resolve(projectPath, relativePath);
  if (!isInsideRoot(target, projectPath)) throw new Error("review target escapes projectPath");
  if (protectedPathFor(target)) throw new Error(`Protected review target: ${relativePath}`);
  return target;
}

const MAX_RETAINED_RUNS = 100;

function createCodingHub(options = {}) {
  const now = options.now || (() => new Date());
  const worktreeManager = options.worktreeManager || createWorktreeManager(options);
  const agentRegistry = options.agentRegistry || createAgentRegistry(options);
  const preferencesStore =
    options.preferencesStore || createPreferencesStore({ filePath: options.preferencesFilePath, now });
  const getZedIntegration =
    typeof options.getZedIntegration === "function"
      ? options.getZedIntegration
      : () => options.zedIntegration || null;
  const agentActivity = options.agentActivity || null;
  const notifyTray = typeof options.notifyTray === "function" ? options.notifyTray : async () => false;
  const snapshotStore = options.snapshotStore || null;
  const pendingWritesDir = options.pendingWritesDir || null;

  const runs = new Map();
  const runControllers = new Map();
  const runPromises = new Map();
  const pendingReviews = new Map();
  const localFailureCounts = new Map();

  function trimRunsIfNeeded() {
    while (runs.size > MAX_RETAINED_RUNS) {
      const oldestKey = runs.keys().next().value;
      if (!oldestKey) break;
      const oldest = runs.get(oldestKey);
      if (oldest && (oldest.status === "running" || oldest.status === "awaiting_cloud_approval")) {
        break;
      }
      runs.delete(oldestKey);
    }
  }

  function emitTrayWorking({ working, run, message }) {
    try {
      const res = notifyTray({
        type: "coding-hub",
        state: working ? "working" : run.status,
        working: Boolean(working),
        runId: run.id,
        agentId: run.agentId,
        agentName: run.agentName,
        title: working ? `${run.agentName} is working` : `${run.agentName} ${run.status}`,
        text: message || run.task,
        at: now().toISOString(),
      });
      if (res && typeof res.catch === "function") res.catch(() => {});
    } catch {
      // Tray notifications are best-effort.
    }
  }

  function recordProgress(run, activityRun, event = {}) {
    const entry = {
      at: now().toISOString(),
      stage: String(event.stage || "progress"),
      message: String(event.message || "").trim(),
      percent: Number.isFinite(Number(event.percent)) ? Number(event.percent) : null,
    };
    run.progress.push(entry);
    if (run.progress.length > 100) run.progress.shift();

    if (agentActivity && activityRun) {
      agentActivity.setPlanSteps(activityRun, [
        {
          title: entry.message || `${run.agentName}: ${entry.stage}`,
          status: entry.stage === "finished" ? "done" : "in_progress",
        },
      ]);
    }
    if (entry.message) {
      emitTrayWorking({ working: true, run, message: entry.message });
    }
  }

  function writeOptionalPendingWriteFile(reviewEntry) {
    if (!pendingWritesDir) return;
    try {
      fs.mkdirSync(pendingWritesDir, { recursive: true });
      const filePath = path.join(pendingWritesDir, `${reviewEntry.id}.json`);
      fs.writeFileSync(
        filePath,
        `${JSON.stringify(
          {
            kind: "coding-hub-review",
            reviewId: reviewEntry.id,
            runId: reviewEntry.runId,
            projectPath: reviewEntry.projectPath,
            relativePath: reviewEntry.relativePath,
            changeType: reviewEntry.changeType,
            summary: reviewEntry.summary,
            createdAt: reviewEntry.createdAt,
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    } catch {
      // Pending review store still tracks the entry in memory.
    }
  }

  function convertChangesToPendingReviews(run, collected) {
    // Validate the entire batch before creating any proposals.
    for (const change of collected.changes) reviewTarget(run.projectPath, change.relativePath);
    const zed = getZedIntegration();
    if (zed && typeof zed.setWorkspace === "function") {
      zed.setWorkspace(run.projectPath, { reason: "coding-hub" });
    }

    const proposals = [];
    const reviews = [];

    for (const change of collected.changes) {
      const summary = `${run.agentName}: ${change.changeType} ${change.relativePath} (${run.task.slice(0, 80)})`;

      if (change.changeType === "modified" && zed && typeof zed.createEditProposal === "function" && !change.isBinary) {
        try {
          const proposal = zed.createEditProposal({
            path: change.relativePath,
            proposedContent: change.afterContent,
            summary,
            allowShrink: true,
          });
          proposals.push(proposal);
          const entry = {
            id: `review-${crypto.randomUUID().slice(0, 12)}`,
            runId: run.id,
            projectPath: run.projectPath,
            relativePath: change.relativePath,
            changeType: "modified",
            status: "pending",
            proposalId: proposal.id,
            diff: proposal.diff,
            summary: proposal.summary,
            originalContent: change.beforeContent,
            proposedContent: change.afterContent,
            createdAt: now().toISOString(),
          };
          pendingReviews.set(entry.id, entry);
          reviews.push(entry);
          continue;
        } catch (error) {
          // Fall back to pending review entry if syntax/size guard rejected it so user still sees the diff.
          const fallbackEntry = {
            id: `review-${crypto.randomUUID().slice(0, 12)}`,
            runId: run.id,
            projectPath: run.projectPath,
            relativePath: change.relativePath,
            changeType: "modified",
            status: "pending",
            proposalId: null,
            proposalError: error?.message || String(error),
            diff: change.diff,
            summary,
            originalContent: change.beforeContent,
            proposedContent: change.afterContent,
            createdAt: now().toISOString(),
          };
          pendingReviews.set(fallbackEntry.id, fallbackEntry);
          reviews.push(fallbackEntry);
          continue;
        }
      }

      // Newly created or deleted (or binary) files cannot go through
      // zedIntegration.createEditProposal because it requires the file to exist
      // on disk in the active branch. Hold them as safe pending review entries
      // without touching the real branch before approval.
      const entry = {
        id: `review-${crypto.randomUUID().slice(0, 12)}`,
        runId: run.id,
        projectPath: run.projectPath,
        relativePath: change.relativePath,
        changeType: change.changeType,
        status: "pending",
        proposalId: null,
        diff: change.diff,
        summary,
        originalContent: change.beforeContent,
        proposedContent: change.afterContent,
        isBinary: change.isBinary,
        createdAt: now().toISOString(),
      };
      pendingReviews.set(entry.id, entry);
      writeOptionalPendingWriteFile(entry);
      reviews.push(entry);
    }

    return { proposals, reviews };
  }

  async function executeRun(run) {
    const adapter = agentRegistry.get(run.agentId);
    if (!adapter) {
      throw new Error(`Unknown coding agent: ${run.agentId}`);
    }

    const controller = new AbortController();
    runControllers.set(run.id, controller);
    run.status = "running";
    run.startedAt = now().toISOString();

    let worktree = null;
    let activityRun = null;

    try {
      if (agentActivity) {
        activityRun = agentActivity.start({ model: adapter.id });
        agentActivity.toolStarted(activityRun, `coding_hub:${adapter.id}`, {
          description: `${adapter.name}: ${run.task.slice(0, 120)}`,
        });
      }
      emitTrayWorking({ working: true, run, message: `Starting ${adapter.name}...` });

      worktree = await worktreeManager.createWorktree({
        repoPath: run.projectPath,
        baseRef: run.baseRef,
        runId: run.id,
      });
      run.worktreePath = worktree.worktreePath;
      run.baseCommit = worktree.baseCommit;

      if (controller.signal.aborted) {
        throw Object.assign(new Error("Run cancelled"), { cancelled: true });
      }

      const result = await adapter.run({
        task: run.task,
        worktreePath: worktree.worktreePath,
        signal: controller.signal,
        onProgress: (event) => recordProgress(run, activityRun, event),
      });

      if (controller.signal.aborted || result?.cancelled) {
        run.status = "cancelled";
        run.endedAt = now().toISOString();
        run.error = "Cancelled";
        if (agentActivity && activityRun) {
          agentActivity.toolEnded(activityRun, `coding_hub:${adapter.id}`, { ok: false, result: "Cancelled" });
          agentActivity.finish(activityRun);
        }
        emitTrayWorking({ working: false, run, message: "Cancelled" });
        return run;
      }

      if (result?.ok === false) {
        throw Object.assign(new Error(result.error || `${adapter.name} failed`), {
          unavailable: result.unavailable || null,
          usageLimit: Boolean(result.usageLimit),
        });
      }

      const collected = await worktreeManager.collectWorktreeChanges({
        worktreePath: worktree.worktreePath,
        baseCommit: worktree.baseCommit,
      });
      const { proposals, reviews } = convertChangesToPendingReviews(run, collected);

      run.status = "completed";
      run.endedAt = now().toISOString();
      run.output = result?.output || "";
      run.summary = result?.summary || `${adapter.name} completed (${collected.summary.total} file(s) changed)`;
      run.changesSummary = collected.summary;
      run.proposals = proposals;
      run.pendingReviews = reviews;

      if (run.agentKind === "local") {
        localFailureCounts.set(normalizeProjectPath(run.projectPath), 0);
      }

      if (agentActivity && activityRun) {
        agentActivity.toolEnded(activityRun, `coding_hub:${adapter.id}`, {
          ok: true,
          result: run.summary,
        });
        agentActivity.finish(activityRun);
      }
      emitTrayWorking({ working: false, run, message: run.summary });
      return run;
    } catch (error) {
      const wasCancelled = controller.signal.aborted || Boolean(error?.cancelled);
      run.status = wasCancelled ? "cancelled" : "failed";
      run.endedAt = now().toISOString();
      run.error = error?.message || String(error);
      if (error?.unavailable) run.unavailable = error.unavailable;
      if (error?.usageLimit) run.usageLimit = true;

      if (!wasCancelled && run.agentKind === "local") {
        const projKey = normalizeProjectPath(run.projectPath);
        const failures = (localFailureCounts.get(projKey) || 0) + 1;
        localFailureCounts.set(projKey, failures);
        const allAdapters = await agentRegistry.listWithAvailability();
        const cloud =
          allAdapters.find((a) => a.kind === "cloud" && a.available) ||
          allAdapters.find((a) => a.kind === "cloud");
        if (cloud) {
          run.handoffSuggestion = evaluateHandoffHeuristics({
            task: run.task,
            localFailureCount: failures,
            preferredCloudAgent: cloud.id,
            preferredCloudAgentName: cloud.name,
          });
        }
      }

      if (agentActivity && activityRun) {
        agentActivity.toolEnded(activityRun, `coding_hub:${adapter.id}`, {
          ok: false,
          result: run.error,
        });
        agentActivity.finish(activityRun);
      }
      emitTrayWorking({ working: false, run, message: run.error });
      return run;
    } finally {
      runControllers.delete(run.id);
      if (worktree?.worktreePath) {
        await worktreeManager
          .cleanupWorktree({ repoPath: run.projectPath, worktreePath: worktree.worktreePath })
          .catch(() => {});
      }
    }
  }

  async function listAgents() {
    return agentRegistry.listWithAvailability();
  }

  function startRunSync({
    task,
    projectPath,
    requestedAgent = null,
    approvedCloud = false,
    baseRef = "HEAD",
    heuristicsInput = {},
    runId = `run-${crypto.randomUUID().slice(0, 12)}`,
  } = {}) {
    const cleanTask = typeof task === "string" ? task.trim() : "";
    if (!cleanTask) {
      throw new Error("task is required");
    }

    const zed = getZedIntegration();
    const resolvedProjectPath = projectPath || zed?.getWorkspace?.()?.path;
    if (!resolvedProjectPath || typeof resolvedProjectPath !== "string") {
      throw new Error("projectPath is required");
    }
    const cleanProjectPath = path.resolve(resolvedProjectPath.trim());
    if (!fs.existsSync(cleanProjectPath) || !fs.statSync(cleanProjectPath).isDirectory()) {
      throw new Error("projectPath does not exist or is not a directory");
    }

    const safeId = validateSafeRunId(runId);
    if (runs.has(safeId)) {
      throw new Error(`Run already exists: ${safeId}`);
    }

    const projKey = normalizeProjectPath(cleanProjectPath);
    const localFailureCount = localFailureCounts.get(projKey) || 0;
    const projectPreference = preferencesStore.get(cleanProjectPath);
    const adapters = agentRegistry.list();

    const decision = selectAgentAndConsent({
      task: cleanTask,
      requestedAgent,
      projectPreference,
      adapters,
      approvedCloud: approvedCloud === true,
      heuristicsInput: {
        ...heuristicsInput,
        localFailureCount: heuristicsInput.localFailureCount ?? localFailureCount,
      },
    });

    const run = {
      id: safeId,
      task: cleanTask,
      projectPath: cleanProjectPath,
      baseRef: String(baseRef || "HEAD"),
      baseCommit: null,
      worktreePath: null,
      agentId: decision.agentId,
      agentName: decision.agentName,
      agentKind: decision.kind,
      selectionSource: decision.selectionSource,
      status: decision.requiresCloudApproval ? "awaiting_cloud_approval" : "queued",
      requiresCloudApproval: decision.requiresCloudApproval,
      approvedCloud: approvedCloud === true,
      consentReason: decision.reason,
      handoffSuggestion: decision.handoffSuggestion,
      progress: [],
      proposals: [],
      pendingReviews: [],
      changesSummary: null,
      summary: null,
      output: null,
      error: null,
      createdAt: now().toISOString(),
      startedAt: null,
      endedAt: null,
    };

    runs.set(run.id, run);
    trimRunsIfNeeded();

    if (decision.requiresCloudApproval) {
      return { run, promise: Promise.resolve(run) };
    }

    const promise = executeRun(run);
    runPromises.set(run.id, promise);
    promise.finally(() => runPromises.delete(run.id));
    return { run, promise };
  }

  async function startRun(params = {}) {
    const { run, promise } = startRunSync(params);
    if (params.background === true || run.status === "awaiting_cloud_approval") {
      return run;
    }
    return promise;
  }

  async function approveRun(id, { background = false } = {}) {
    const safeId = validateSafeRunId(id);
    const run = runs.get(safeId);
    if (!run) {
      throw new Error("coding hub run not found");
    }
    if (run.status !== "awaiting_cloud_approval") {
      throw new Error(`Run ${safeId} is not awaiting cloud approval (status: ${run.status})`);
    }
    run.approvedCloud = true;
    run.requiresCloudApproval = false;
    run.approvedAt = now().toISOString();
    const promise = executeRun(run);
    runPromises.set(run.id, promise);
    promise.finally(() => runPromises.delete(run.id));
    return background ? run : promise;
  }

  async function cancelRun(id) {
    const safeId = validateSafeRunId(id);
    const run = runs.get(safeId);
    if (!run) {
      throw new Error("coding hub run not found");
    }
    if (run.status === "awaiting_cloud_approval" || run.status === "queued") {
      run.status = "cancelled";
      run.endedAt = now().toISOString();
      run.error = "Cancelled by user";
      return run;
    }
    if (run.status === "running") {
      const controller = runControllers.get(safeId);
      if (controller) {
        controller.abort();
      }
      const pendingPromise = runPromises.get(safeId);
      if (pendingPromise) {
        await pendingPromise;
      }
      return run;
    }
    return run;
  }

  function getRun(id) {
    const safeId = validateSafeRunId(id);
    return runs.get(safeId) || null;
  }

  function listRuns() {
    return [...runs.values()].reverse();
  }

  function listPendingReviews({ runId, projectPath } = {}) {
    return [...pendingReviews.values()].filter((entry) => {
      if (runId && entry.runId !== runId) return false;
      if (
        projectPath &&
        normalizeProjectPath(entry.projectPath) !== normalizeProjectPath(projectPath)
      ) {
        return false;
      }
      return entry.status === "pending";
    });
  }

  function approvePendingReview(reviewId, opts = {}) {
    const entry = pendingReviews.get(String(reviewId || ""));
    if (!entry) throw new Error("pending review entry not found");
    if (entry.status !== "pending") throw new Error("pending review entry is not pending");

    const targetPath = reviewTarget(entry.projectPath, entry.relativePath);
    if (entry.changeType === "modified" && entry.proposalId) {
      const zed = getZedIntegration();
      if (!zed) throw new Error("zedIntegration is unavailable");
      const applied = zed.approveEditProposal(entry.proposalId, opts);
      entry.status = "approved";
      entry.appliedAt = now().toISOString();
      return { ...entry, applied };
    }

    if (entry.changeType === "added") {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, String(entry.proposedContent || ""), "utf8");
      entry.status = "approved";
      entry.appliedAt = now().toISOString();
      return { ...entry };
    }

    if (entry.changeType === "deleted") {
      if (fs.existsSync(targetPath)) {
        if (snapshotStore && typeof snapshotStore.recordSnapshot === "function") {
          snapshotStore.recordSnapshot({
            kind: "file",
            key: entry.relativePath,
            scope: path.resolve(entry.projectPath),
            payload: fs.readFileSync(targetPath, "utf8"),
            summary: entry.summary,
            source: "human",
          });
        }
        fs.rmSync(targetPath, { force: true });
      }
      entry.status = "approved";
      entry.appliedAt = now().toISOString();
      return { ...entry };
    }

    // Fallback modified entry without a zed proposal id
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, String(entry.proposedContent || ""), "utf8");
    entry.status = "approved";
    entry.appliedAt = now().toISOString();
    return { ...entry };
  }

  function rejectPendingReview(reviewId, { reason = null } = {}) {
    const entry = pendingReviews.get(String(reviewId || ""));
    if (!entry) throw new Error("pending review entry not found");
    if (entry.status !== "pending") throw new Error("pending review entry is not pending");
    entry.status = "rejected";
    entry.rejectedAt = now().toISOString();
    entry.rejectionReason = reason;
    return { ...entry };
  }

  function getLocalFailureCount(projectPath) {
    return localFailureCounts.get(normalizeProjectPath(projectPath)) || 0;
  }

  return {
    agentRegistry,
    preferencesStore,
    worktreeManager,
    agentActivity,
    notifyTray,
    getZedIntegration,
    convertChangesToPendingReviews,
    listAgents,
    startRun,
    startRunSync,
    approveRun,
    cancelRun,
    getRun,
    listRuns,
    listPendingReviews,
    approvePendingReview,
    rejectPendingReview,
    getLocalFailureCount,
  };
}

module.exports = {
  createCodingHub,
};
