// #1124: everything Mana is doing or has scheduled, in one list, for the
// launcher's Background tasks panel. Read-only except POST .../cancel,
// which only ever calls a source's own existing stop -- a source with no
// stop of its own has canCancel: false here.
//
// Each task: { id, kind, title, status, startedAt?, nextRunAt?, progress?,
// etaSeconds?, detail?, canCancel }, plus (#1318) endedAt?, model?, tokens?,
// toolUses?, currentAction? (a sanitized plain-language step), canStop and
// transcriptUrl? (GET /background-tasks/:id/transcript, its step log), and (#1337) sessionId? of the
// chat that started it. status is running, scheduled, waiting,
// paused, done or failed. progress is { done, total, unit } and only set
// where the source really counts it; a running task without it is
// indeterminate. etaSeconds is only set where the rate so far is a fair
// guide (elapsed / fraction done), never guessed.
//
// #1541: steps? is a checklist [{ title, status }] (status pending,
// in_progress, done, skipped or failed): an agent run's own plan
// (task_steps__update), or deep research's stages.
//
// #491: canPause / paused on self-work and research: POST .../pause holds the
// run at its next step for a mid-task handoff, POST .../resume { note } lets
// it go on (the note is passed to it), and cancel still ends it.
//
// Sources come in as context.backgroundTaskSources (server.js); any of
// them may be missing, and one that throws is left out of the list rather
// than failing it.
const rateLimit = require("express-rate-limit");
const { cancelResearchJob, pauseResearchJob, resumeResearchJob } = require("./deep-research-capability");
const { sanitizeDescription } = require("../ai/step-description");
const { AttachmentBatchError } = require("../attachment-batches");
const { DocumentApprovalError } = require("../document-access");
const { isLocalRestartRequest, presentsAdminKey } = require("../admin-key");
const { ValidationError, sendValidationError } = require("../request-validation");

// server.js's app-wide limiter already covers these; a route-local one is
// what CodeQL can see (same as memory-facts-capability.js). The panel polls
// every 3 s, well under it.
const backgroundTasksRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.MANA_RATE_LIMIT_MAX || 300),
  standardHeaders: true,
  legacyHeaders: false,
});

const KEY = "backgroundTasks";

function iso(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function msOf(value) {
  if (Number.isFinite(value)) return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

// Seconds left at the rate so far, or undefined when there's nothing
// measured yet (or nothing left).
function etaSeconds(startedAtMs, done, total, nowMs) {
  const elapsed = nowMs - startedAtMs;
  if (!(done > 0 && total > done && elapsed > 0)) return undefined;
  return Math.round(((elapsed / done) * (total - done)) / 1000);
}

function progressOf(done, total, unit) {
  if (!(Number.isFinite(done) && Number.isFinite(total) && total > 0)) return undefined;
  return { done: Math.min(Math.max(done, 0), total), total, unit };
}

// A scheduled job's countdown, from its last run (or creation) to the next.
function countdown(fromMs, nextMs, nowMs) {
  if (!(Number.isFinite(fromMs) && nextMs > fromMs)) return undefined;
  return progressOf(nowMs - fromMs, nextMs - fromMs, "ms");
}

function nextDailyAt(time, nowMs, skipToday) {
  const [hour, minute] = String(time).split(":").map(Number);
  const next = new Date(nowMs);
  next.setHours(hour, minute, 0, 0);
  if (skipToday) next.setDate(next.getDate() + 1);
  return next.getTime();
}

// Deep research's stages (tools/deep-research.js onProgress steps) as a
// checklist; reflecting is part of writing, it rewrites the report.
const RESEARCH_STAGES = [
  ["Plan the searches", ["starting", "planning"]],
  ["Search the web", ["searching"]],
  ["Read the sources", ["reading"]],
  ["Write the report", ["synthesizing", "reflecting", "done"]],
];

function researchSteps(job) {
  const at = RESEARCH_STAGES.findIndex(([, steps]) => steps.includes(job.progress?.step));
  const current = at < 0 ? 0 : at;
  const ended = { done: "done", error: "failed", cancelled: "skipped" }[job.status];
  return RESEARCH_STAGES.map(([title], i) => {
    if (job.status === "done") return { title, status: "done" };
    if (i < current) return { title, status: "done" };
    if (i > current) return { title, status: ended === "skipped" ? "skipped" : "pending" };
    return { title, status: ended || "in_progress" };
  });
}

const collectors = {
  attachmentBatches({ attachmentBatches }) {
    return attachmentBatches?.list() ?? [];
  },

  cron({ cron }, t) {
    const scheduler = cron?.();
    if (!scheduler) return [];
    return scheduler.listJobs().map((job) => ({
      id: `${job.jobType === "reminder" ? "reminder" : "cron"}:${job.id}`,
      kind: job.jobType === "reminder" ? "reminder" : "cron",
      title: job.name,
      status: job.enabled === false ? "paused" : "scheduled",
      nextRunAt: iso(job.nextRunAt),
      progress: job.enabled === false ? undefined : countdown(job.lastRunAt ?? job.createdAt, job.nextRunAt, t),
      detail: job.lastError ? `Last run failed: ${job.lastError}` : undefined,
      canCancel: true,
    }));
  },

  heartbeat({ heartbeat, heartbeatEnabled, isGaming }) {
    const hb = heartbeat?.();
    if (!hb) return [];
    const paused = heartbeatEnabled?.() === false || isGaming?.();
    return hb.listChecks().map((check) => ({
      id: `heartbeat:${check.id}`,
      kind: "heartbeat",
      title: check.text,
      status: check.awaitingApproval ? "waiting" : paused ? "paused" : "scheduled",
      // 0: never run, so it's due at the next minute's check.
      nextRunAt: check.awaitingApproval || !check.nextRunAt ? undefined : iso(check.nextRunAt),
      detail: check.awaitingApproval
        ? "Waiting for your OK in the approval queue"
        : check.lastError
          ? `Last run failed: ${check.lastError}`
          : check.approved
            ? undefined
            : "Does a dry run first, then asks for your OK",
      canCancel: false,
    }));
  },

  proactive({ proactive }) {
    if (!proactive) return [];
    return proactive.listHeld().map((remark) => ({
      id: `proactive:${remark.reason}:${remark.expiresAt}`,
      kind: "proactive",
      title: remark.title || "Something to tell you",
      status: "waiting",
      detail: remark.text,
      canCancel: false,
    }));
  },

  briefing({ briefing }, t) {
    const st = briefing?.status();
    if (!st?.enabled) return [];
    if (st.running) return [{ id: "briefing", kind: "briefing", title: "Daily briefing", status: "running", canCancel: false }];
    const doneToday = st.lastDay === new Date(t).toDateString();
    const next = nextDailyAt(st.time, t, doneToday);
    return [
      {
        id: "briefing",
        kind: "briefing",
        title: "Daily briefing",
        // Past its time today: it goes out when I'm next seen at the PC.
        status: next <= t ? "waiting" : "scheduled",
        nextRunAt: next <= t ? undefined : iso(next),
        detail: next <= t ? "Waiting until you're back at the PC" : undefined,
        canCancel: false,
      },
    ];
  },

  dreamMode({ dreamMode, isGaming }, t) {
    const dm = dreamMode?.();
    if (!dm || !(dm.everyMs > 0) || !Number.isFinite(dm.scheduledAt)) return [];
    const base = { id: "dream-mode", kind: "memory", title: "Dream mode (memory upkeep)", canCancel: false };
    if (dm.runningSince) return [{ ...base, status: "running", startedAt: iso(dm.runningSince) }];
    // setInterval's next tick.
    const next = dm.scheduledAt + Math.max(1, Math.ceil((t - dm.scheduledAt) / dm.everyMs)) * dm.everyMs;
    return [
      {
        ...base,
        status: isGaming?.() ? "paused" : "scheduled",
        nextRunAt: iso(next),
        detail: isGaming?.() ? "Paused while a game is running" : undefined,
      },
    ];
  },

  embeddings({ embeddings }, t) {
    const st = embeddings?.status();
    if (!st?.running) return [];
    const done = st.processed - st.startProcessed;
    const total = st.total - st.startProcessed;
    return [
      {
        id: "retriever-embeddings",
        kind: "memory",
        title: "Indexing files for search",
        status: "running",
        startedAt: iso(st.startedAt),
        progress: progressOf(done, total, "files"),
        etaSeconds: etaSeconds(st.startedAt, done, total, t),
        detail: st.lastError ? `Last error: ${st.lastError}` : undefined,
        canCancel: false,
      },
    ];
  },

  memoryVault({ memoryVault }) {
    const st = memoryVault?.();
    if (!st?.vaultDir) return [];
    return [
      {
        id: "memory-vault",
        kind: "memory",
        title: "Obsidian vault sync",
        status: st.error ? "failed" : "waiting",
        detail: st.error ? st.error : `${st.notes} notes, synced when either side changes`,
        canCancel: false,
      },
    ];
  },

  research({ researchJobs }) {
    if (!researchJobs) return [];
    const status = { running: "running", done: "done", cancelled: "done", error: "failed" };
    return [...researchJobs.values()].map((job) => {
      const paused = job.status === "running" && Boolean(job.gate?.paused);
      return {
      id: `research:${job.id}`,
      kind: "research",
      title: job.question ? `Research: ${job.question}` : "Research",
      status: paused ? "paused" : status[job.status] || "running",
      startedAt: job.startedAt,
      // Sources read is the one step it counts; the rest is indeterminate.
      progress: job.status === "running" && job.progress?.step === "reading" ? progressOf(job.progress.index, job.progress.total, "sources") : undefined,
      detail: paused ? "Paused for you. Resume with a note to steer the report." : job.status === "cancelled" ? "Cancelled" : job.error || job.progress?.label,
      currentAction: job.status === "running" ? sanitizeDescription(job.progress?.label) || undefined : undefined,
      canCancel: job.status === "running" && !job.cancelRequested,
      canPause: job.status === "running" && !job.cancelRequested,
      paused,
      // #1337: the chat that started it.
      sessionId: job.sessionId || undefined,
      steps: researchSteps(job),
      };
    });
  },

  selfWork({ selfWork }) {
    const st = selfWork?.()?.status();
    if (!st || st.state === "idle") return [];
    const status = { running: "running", "pr-open": "done", "no-change": "done", stopped: "done", "needs-you": "waiting" };
    return [
      {
        id: "self-work",
        kind: "self-work",
        title: `#${st.issue}: ${st.title}`,
        status: st.state === "running" && st.paused ? "paused" : status[st.state] || "failed",
        startedAt: st.startedAt,
        // Rounds out of goal mode's cap: she may finish before it, so no ETA.
        progress: st.state === "running" && st.round > 0 ? progressOf(st.round, st.maxRounds, "rounds") : undefined,
        detail: st.state === "running" && st.paused ? `Paused for you. Her worktree: ${st.worktree}` : st.step || undefined,
        currentAction: st.state === "running" && !st.paused ? sanitizeDescription(st.step) || undefined : undefined,
        toolUses: st.log?.length,
        transcript: true,
        canCancel: st.state === "running",
        canPause: st.state === "running",
        paused: st.state === "running" && Boolean(st.paused),
        sessionId: st.sessionId || undefined,
      },
    ];
  },

  agent({ agentActivity }, t) {
    if (!agentActivity) return [];
    const task = (run, running) => ({
      id: `agent:${run.id}`,
      kind: "agent",
      title: "Working on your message",
      status: running ? "running" : "done",
      startedAt: run.startedAt || iso(t - run.elapsedMs),
      endedAt: running ? undefined : run.endedAt,
      detail: run.stopping ? "Stopping..." : run.tool ? `Using ${run.tool}` : `${run.toolCount} tool call(s) so far`,
      model: run.model || undefined,
      tokens: run.tokens ?? undefined,
      toolUses: run.toolCount,
      currentAction: running ? run.description || "Thinking" : undefined,
      steps: agentActivity.planSteps?.(run.id)?.length ? agentActivity.planSteps(run.id) : undefined,
      transcript: true,
      canCancel: running && !run.stopping,
    });
    return [
      ...agentActivity.list().map((run) => task(run, true)),
      ...(agentActivity.listRecent?.() || []).map((run) => task(run, false)),
    ];
  },

  models({ llama, llamaBuilds, fishWarmup }, t) {
    const items = [];
    const loading = llama?.getStatus().loading;
    if (loading) {
      items.push({
        id: "llama-load",
        kind: "model",
        title: `Loading ${String(loading.model).split(/[\\/]/).pop()}`,
        status: "running",
        startedAt: iso(loading.since),
        canCancel: false,
      });
    }
    const job = llamaBuilds?.getStatus().job;
    if (job) {
      const dl = job.download;
      const progress = dl && progressOf(dl.done, dl.total, "bytes");
      items.push({
        id: "llama-update",
        kind: "model",
        title: job.tag ? `Updating llama.cpp to ${job.tag}` : "Updating llama.cpp",
        status: job.state === "running" ? "running" : job.state === "failed" ? "failed" : "done",
        progress,
        etaSeconds: progress ? etaSeconds(dl.since, dl.done, dl.total, t) : undefined,
        detail: job.error || job.step || undefined,
        canCancel: false,
      });
    }
    const fish = fishWarmup?.();
    if (fish === "warming" || fish === "failed") {
      items.push({
        id: "fish-warmup",
        kind: "model",
        title: "Warming up Fish Speech",
        status: fish === "warming" ? "running" : "failed",
        canCancel: false,
      });
    }
    return items;
  },
};

function listBackgroundTasks(sources = {}) {
  const t = (sources.now || Date.now)();
  const tasks = [];
  for (const [name, collect] of Object.entries(collectors)) {
    try {
      tasks.push(...collect(sources, t));
    } catch (e) {
      console.warn(`background-tasks: ${name} failed:`, e?.message || e);
    }
  }
  // Drop undefined fields so the JSON only carries what's known.
  return tasks.map(({ transcript, ...task }) =>
    JSON.parse(
      JSON.stringify({
        ...task,
        canStop: task.canCancel,
        transcriptUrl: transcript ? `/background-tasks/${encodeURIComponent(task.id)}/transcript` : undefined,
      }),
    ),
  );
}

// #1318: a task's step log ({ id, title, steps }), or null.
function backgroundTaskTranscript(sources = {}, id) {
  const task = listBackgroundTasks(sources).find((t) => t.id === id);
  if (!task?.transcriptUrl) return null;
  const [kind, ...rest] = String(id).split(":");
  if (kind === "agent") {
    const steps = sources.agentActivity?.steps(rest.join(":"));
    return steps ? { id, title: task.title, steps } : null;
  }
  // self-work: its log lines are its steps; the last one is current
  // while it runs.
  const log = sources.selfWork?.()?.status().log || [];
  const steps = log.map((entry, i) => {
    const last = i === log.length - 1;
    const running = last && task.status === "running";
    return {
      id: `s${i + 1}`,
      kind: "agent",
      description: sanitizeDescription(entry.text),
      status: running ? "running" : last && task.status === "failed" ? "failed" : "done",
      startedAt: entry.at,
      endedAt: running ? null : log[i + 1]?.at || entry.at,
    };
  });
  return { id, title: task.title, steps };
}

// true, false (the task has ended or can't be stopped), or null (no such task).
function cancelBackgroundTask(sources = {}, id) {
  const [kind, ...rest] = String(id).split(":");
  const key = rest.join(":");
  switch (kind) {
    case "reminder":
    case "cron": {
      const scheduler = sources.cron?.();
      const job = scheduler?.listJobs().find((j) => j.id === key && (j.jobType === "reminder") === (kind === "reminder"));
      return job ? scheduler.removeJob(key) : null;
    }
    case "research": {
      const job = sources.researchJobs?.get(key);
      if (!job) return null;
      if (job.status !== "running" || job.cancelRequested) return false;
      cancelResearchJob(job);
      return true;
    }
    case "self-work": {
      const selfWork = sources.selfWork?.();
      if (!selfWork || selfWork.status().state === "idle") return null;
      return selfWork.stop();
    }
    case "agent":
      return sources.agentActivity ? sources.agentActivity.stop(key) || null : null;
    case "attachment-batch":
      return sources.attachmentBatches?.cancel(id) ?? null;
    default:
      return listBackgroundTasks(sources).some((task) => task.id === id) ? false : null;
  }
}

// #491: true, false (not running, or already in that state), or null (no
// such task, or one that can't be handed over).
function pauseBackgroundTask(sources = {}, id, { resume = false, note } = {}) {
  const [kind, ...rest] = String(id).split(":");
  if (kind === "research") {
    const job = sources.researchJobs?.get(rest.join(":"));
    if (!job) return null;
    return resume ? resumeResearchJob(job, note) : pauseResearchJob(job);
  }
  if (kind === "self-work") {
    const selfWork = sources.selfWork?.();
    if (!selfWork?.pause || selfWork.status().state === "idle") return null;
    return resume ? selfWork.resume(note) : selfWork.pause();
  }
  return null;
}

function registerBackgroundTasksRoutes(app, context = {}) {
  const sources = context.backgroundTaskSources || {};
  const { checkAdminAuth } = context;
  if (typeof checkAdminAuth !== "function") throw new Error("background tasks need checkAdminAuth");
  // The paired-phone and other remote task views don't get private batch
  // results or metadata, even if the caller can read ordinary tasks.
  const canAccessBatches = req => isLocalRestartRequest(req) && presentsAdminKey(req, context.attachmentBatchEnv);
  const requireBatchAccess = (req, res) => {
    if (canAccessBatches(req)) return true;
    res.status(403).json({ error: "Attachment analysis is only available from the Mana desktop on this PC." });
    return false;
  };

  app.get("/background-tasks", backgroundTasksRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    const tasks = listBackgroundTasks(sources);
    return res.json({ tasks: canAccessBatches(req) ? tasks : tasks.filter(task => task.kind !== "attachment-batch") });
  });

  if (sources.attachmentBatches) {
    app.post("/background-tasks/attachment-batch", backgroundTasksRateLimiter, async (req, res) => {
      if (!requireBatchAccess(req, res)) return;
      try {
        return res.status(202).json(await sources.attachmentBatches.start(req.body));
      } catch (error) {
        if (error instanceof ValidationError) return sendValidationError(res, error);
        if (error instanceof DocumentApprovalError) return res.status(409).json({ error: error.message });
        if (error instanceof AttachmentBatchError) return res.status(error.status).json({ error: error.message });
        return res.status(500).json({ error: "Could not start the local file analysis." });
      }
    });

    app.get("/background-tasks/:id/report", backgroundTasksRateLimiter, (req, res) => {
      if (!requireBatchAccess(req, res)) return;
      const report = sources.attachmentBatches.report(req.params.id);
      if (!report) return res.status(404).json({ error: "No completed report is available." });
      res.set("Cache-Control", "no-store");
      return res.json(report);
    });
  }

  app.get("/background-tasks/:id/transcript", backgroundTasksRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    const transcript = backgroundTaskTranscript(sources, req.params.id);
    if (!transcript) return res.status(404).json({ error: "no transcript for that task" });
    return res.json(transcript);
  });

  app.post("/background-tasks/:id/cancel", backgroundTasksRateLimiter, (req, res) => {
    if (req.params.id.startsWith("attachment-batch:")) {
      if (!requireBatchAccess(req, res)) return;
    } else if (!checkAdminAuth(req, res)) return;
    const cancelled = cancelBackgroundTask(sources, req.params.id);
    if (cancelled === null) return res.status(404).json({ error: "no such background task" });
    if (!cancelled) return res.status(409).json({ error: "that task can't be cancelled now" });
    return res.json({ ok: true });
  });

  for (const action of ["pause", "resume"]) {
    app.post(`/background-tasks/:id/${action}`, backgroundTasksRateLimiter, (req, res) => {
      if (!checkAdminAuth(req, res)) return;
      const note = typeof req.body?.note === "string" ? req.body.note : undefined;
      const done = pauseBackgroundTask(sources, req.params.id, { resume: action === "resume", note });
      if (done === null) return res.status(404).json({ error: "no task by that id can be handed over" });
      if (!done) return res.status(409).json({ error: `that task can't be ${action}d now` });
      return res.json({ ok: true });
    });
  }
}

const backgroundTasksCapability = {
  key: KEY,
  registerRoutes: registerBackgroundTasksRoutes,
};

module.exports = {
  backgroundTaskTranscript,
  backgroundTasksCapability,
  cancelBackgroundTask,
  etaSeconds,
  listBackgroundTasks,
  pauseBackgroundTask,
  registerBackgroundTasksRoutes,
  researchSteps,
};
