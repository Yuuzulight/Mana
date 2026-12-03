const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_MAX_LOCAL_CONCURRENT = 1;
const MAX_REDIRECT_RESTARTS = 5;

const TERMINAL_STATUSES = new Set(["completed", "failed", "stopped", "cancelled", "skipped"]);
const FAILED_TERMINAL_STATUSES = new Set(["failed", "stopped", "cancelled", "skipped"]);

function isLocalPiece(piece) {
  if (!piece) return false;
  if (piece.agentKind) return String(piece.agentKind).toLowerCase() === "local";
  return String(piece.agentId || "local").toLowerCase() === "local";
}

function buildEffectiveTask(baseTask, redirects = []) {
  if (!redirects.length) return baseTask;
  const notes = redirects.map((r, i) => `${i + 1}. ${r.guidance}`).join("\n");
  return `${baseTask}\n\n[User redirect guidance]:\n${notes}`;
}

function createTeamScheduler(options = {}) {
  const defaultMaxConcurrent = Math.max(
    1,
    Number(options.maxConcurrent || DEFAULT_MAX_CONCURRENT),
  );
  const defaultMaxLocalConcurrent = Math.max(
    1,
    Number(options.maxLocalConcurrent || DEFAULT_MAX_LOCAL_CONCURRENT),
  );
  const now = typeof options.now === "function" ? options.now : () => new Date();

  function start(
    rawPieces,
    executePiece,
    {
      maxConcurrent = defaultMaxConcurrent,
      maxLocalConcurrent = defaultMaxLocalConcurrent,
      onPieceChange = null,
    } = {},
  ) {
    if (!Array.isArray(rawPieces) || rawPieces.length === 0) {
      throw new Error("pieces must be a non-empty array");
    }
    if (typeof executePiece !== "function") {
      throw new Error("executePiece callback is required");
    }

    const totalCap = Math.max(1, Number(maxConcurrent || DEFAULT_MAX_CONCURRENT));
    const localCap = Math.max(1, Number(maxLocalConcurrent || DEFAULT_MAX_LOCAL_CONCURRENT));
    const iso = () => now().toISOString();

    const pieces = rawPieces.map((p) => ({
      ...p,
      dependsOn: Array.isArray(p.dependsOn) ? [...p.dependsOn] : [],
      expectedFiles: Array.isArray(p.expectedFiles) ? [...p.expectedFiles] : [],
      status: "queued",
      effectiveTask: p.task,
      redirects: [],
      redirectGuidance: null,
      redirectCount: 0,
      stopping: false,
      stopRequested: false,
      cancelRequested: false,
      stopped: false,
      skipped: false,
      blockedBy: [],
      startedAt: null,
      endedAt: null,
      error: null,
      result: null,
    }));

    const pieceMap = new Map(pieces.map((p) => [p.id, p]));
    const activeRuns = new Map();
    const stats = {
      maxConcurrent: totalCap,
      maxLocalConcurrent: localCap,
      peakTotalConcurrent: 0,
      peakLocalConcurrent: 0,
    };

    let settled = false;
    let resolveRun;
    const promise = new Promise((resolve) => {
      resolveRun = resolve;
    });

    function notify(piece, event) {
      if (typeof onPieceChange === "function") {
        try {
          onPieceChange(piece, event);
        } catch {
          // Best-effort observer
        }
      }
    }

    function runningLocalCount() {
      let count = 0;
      for (const active of activeRuns.values()) {
        if (isLocalPiece(active.piece)) count += 1;
      }
      return count;
    }

    function markBlockedDependents() {
      let changed = true;
      while (changed) {
        changed = false;
        for (const piece of pieces) {
          if (piece.status !== "queued") continue;
          const failedDeps = piece.dependsOn.filter((depId) => {
            const dep = pieceMap.get(depId);
            return dep && FAILED_TERMINAL_STATUSES.has(dep.status);
          });
          if (failedDeps.length > 0) {
            piece.status = "skipped";
            piece.skipped = true;
            piece.blockedBy = failedDeps;
            piece.endedAt = iso();
            piece.error = `Skipped because dependency failed or stopped: ${failedDeps.join(", ")}`;
            notify(piece, "skipped");
            changed = true;
          }
        }
      }
    }

    function checkDone() {
      if (settled) return true;
      if (activeRuns.size > 0) return false;
      const hasQueued = pieces.some((p) => p.status === "queued");
      if (hasQueued) return false;
      settled = true;
      resolveRun({ pieces, stats: { ...stats } });
      return true;
    }

    function launchPiece(piece) {
      const controller = new AbortController();
      const redirectListeners = new Set();
      const active = {
        piece,
        controller,
        redirectListeners,
        redirectRequested: false,
      };
      activeRuns.set(piece.id, active);

      piece.status = "running";
      piece.stopping = false;
      if (!piece.startedAt) {
        piece.startedAt = iso();
      }

      const localNow = runningLocalCount();
      if (activeRuns.size > stats.peakTotalConcurrent) {
        stats.peakTotalConcurrent = activeRuns.size;
      }
      if (localNow > stats.peakLocalConcurrent) {
        stats.peakLocalConcurrent = localNow;
      }

      notify(piece, "started");

      const context = {
        task: piece.effectiveTask,
        signal: controller.signal,
        attempt: piece.redirectCount + 1,
        getGuidance: () => piece.redirects.map((r) => r.guidance),
        onRedirect: (fn) => {
          if (typeof fn === "function") {
            redirectListeners.add(fn);
            return () => redirectListeners.delete(fn);
          }
          return () => {};
        },
      };

      Promise.resolve()
        .then(() => executePiece(piece, context))
        .then(
          (result) => {
            activeRuns.delete(piece.id);

            if (piece.cancelRequested) {
              piece.status = "cancelled";
              piece.stopping = false;
              piece.endedAt = iso();
              piece.error = "Cancelled by user";
              notify(piece, "cancelled");
            } else if (piece.stopRequested) {
              piece.status = "stopped";
              piece.stopped = true;
              piece.stopping = false;
              piece.endedAt = iso();
              piece.error = "Stopped by user";
              notify(piece, "stopped");
            } else if (active.redirectRequested) {
              piece.status = "queued";
              piece.stopping = false;
              notify(piece, "requeued_after_redirect");
            } else if (result && result.ok === false) {
              piece.status = result.cancelled ? "stopped" : "failed";
              piece.stopped = Boolean(result.cancelled);
              piece.stopping = false;
              piece.endedAt = iso();
              piece.result = result;
              piece.error = result.error || "Piece failed";
              notify(piece, piece.status);
            } else {
              piece.status = "completed";
              piece.stopping = false;
              piece.endedAt = iso();
              piece.result = result ?? { ok: true };
              piece.error = null;
              notify(piece, "completed");
            }
          },
          (error) => {
            activeRuns.delete(piece.id);

            if (piece.cancelRequested) {
              piece.status = "cancelled";
              piece.stopping = false;
              piece.endedAt = iso();
              piece.error = "Cancelled by user";
              notify(piece, "cancelled");
            } else if (piece.stopRequested) {
              piece.status = "stopped";
              piece.stopped = true;
              piece.stopping = false;
              piece.endedAt = iso();
              piece.error = "Stopped by user";
              notify(piece, "stopped");
            } else if (active.redirectRequested) {
              piece.status = "queued";
              piece.stopping = false;
              notify(piece, "requeued_after_redirect");
            } else {
              piece.status = error?.cancelled ? "stopped" : "failed";
              piece.stopped = Boolean(error?.cancelled);
              piece.stopping = false;
              piece.endedAt = iso();
              piece.error = error?.message || String(error);
              notify(piece, piece.status);
            }
          },
        )
        .finally(() => {
          scheduleNext();
        });
    }

    function scheduleNext() {
      if (settled) return;
      markBlockedDependents();

      for (const piece of pieces) {
        if (activeRuns.size >= totalCap) break;
        if (piece.status !== "queued") continue;

        const depsReady = piece.dependsOn.every((depId) => {
          const dep = pieceMap.get(depId);
          return dep && dep.status === "completed";
        });
        if (!depsReady) continue;

        if (isLocalPiece(piece) && runningLocalCount() >= localCap) {
          continue;
        }

        launchPiece(piece);
      }

      if (!checkDone() && activeRuns.size === 0) {
        const remaining = pieces.filter((p) => p.status === "queued");
        if (remaining.length > 0) {
          for (const piece of remaining) {
            piece.status = "failed";
            piece.endedAt = iso();
            piece.error = "Unresolvable dependency cycle or blocked queue";
            notify(piece, "failed");
          }
          checkDone();
        }
      }
    }

    function stop(pieceId) {
      const piece = pieceMap.get(String(pieceId || ""));
      if (!piece) {
        return { ok: false, notFound: true, reason: `Piece not found: ${pieceId}` };
      }
      if (TERMINAL_STATUSES.has(piece.status)) {
        return {
          ok: false,
          alreadyFinished: true,
          status: piece.status,
          reason: `Piece "${piece.id}" already finished (${piece.status})`,
        };
      }
      if (piece.status === "queued") {
        piece.status = "stopped";
        piece.stopped = true;
        piece.stopRequested = true;
        piece.endedAt = iso();
        piece.error = "Stopped by user";
        notify(piece, "stopped");
        scheduleNext();
        return { ok: true, mode: "queued", piece };
      }
      const active = activeRuns.get(piece.id);
      piece.stopRequested = true;
      piece.stopping = true;
      notify(piece, "stopping");
      if (active) {
        active.controller.abort(new Error("Stopped by user"));
      }
      return { ok: true, mode: "running", piece };
    }

    function redirect(pieceId, guidance) {
      const cleanGuidance = typeof guidance === "string" ? guidance.trim() : "";
      if (!cleanGuidance) {
        throw new Error("guidance is required");
      }
      const piece = pieceMap.get(String(pieceId || ""));
      if (!piece) {
        return { ok: false, notFound: true, reason: `Piece not found: ${pieceId}` };
      }
      if (TERMINAL_STATUSES.has(piece.status)) {
        return {
          ok: false,
          alreadyFinished: true,
          status: piece.status,
          reason: `Piece "${piece.id}" already finished (${piece.status})`,
        };
      }

      piece.redirects.push({ guidance: cleanGuidance, at: iso() });
      piece.redirectGuidance = cleanGuidance;
      piece.effectiveTask = buildEffectiveTask(piece.task, piece.redirects);

      if (piece.status === "queued") {
        notify(piece, "redirected");
        return { ok: true, mode: "queued", piece };
      }

      const active = activeRuns.get(piece.id);
      if (active && active.redirectListeners.size > 0) {
        for (const listener of active.redirectListeners) {
          try {
            listener(cleanGuidance, {
              piece,
              guidance: cleanGuidance,
              allRedirects: piece.redirects.map((r) => ({ ...r })),
            });
          } catch {
            // Ignore listener errors
          }
        }
        notify(piece, "redirected");
        return { ok: true, mode: "live", piece };
      }

      if (piece.redirectCount >= MAX_REDIRECT_RESTARTS) {
        return {
          ok: false,
          reason: `Piece "${piece.id}" exceeded max redirect restarts (${MAX_REDIRECT_RESTARTS})`,
        };
      }

      if (active) {
        piece.redirectCount += 1;
        active.redirectRequested = true;
        notify(piece, "redirected");
        active.controller.abort(new Error("Redirected by user"));
      }
      return { ok: true, mode: "restart", piece };
    }

    function cancelAll() {
      for (const piece of pieces) {
        if (piece.status === "queued") {
          piece.status = "cancelled";
          piece.cancelRequested = true;
          piece.endedAt = iso();
          piece.error = "Cancelled by user";
          notify(piece, "cancelled");
        } else if (piece.status === "running") {
          piece.cancelRequested = true;
          piece.stopping = true;
          notify(piece, "cancelling");
          const active = activeRuns.get(piece.id);
          if (active) {
            active.controller.abort(new Error("Team cancelled"));
          }
        }
      }
      scheduleNext();
    }

    scheduleNext();

    return {
      promise,
      stop,
      redirect,
      cancelAll,
      getPieces: () => pieces,
      getStats: () => ({ ...stats }),
    };
  }

  return {
    start,
  };
}

module.exports = {
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_MAX_LOCAL_CONCURRENT,
  isLocalPiece,
  buildEffectiveTask,
  createTeamScheduler,
};
