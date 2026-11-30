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
// Sources come in as context.backgroundTaskSources (server.js); any of
// them may be missing, and one that throws is left out of the list rather
// than failing it.
//
// #1569: GET /background-tasks/events pushes the list as it changes, and
// jobs started outside Mana report in with POST /background-tasks/external.
const crypto = require("node:crypto");
const rateLimit = require("express-rate-limit");
const { cancelResearchJob } = require("./deep-research-capability");
const { sanitizeDescription } = require("../ai/step-description");

// server.js's app-wide limiter already covers these; a route-local one is
// what CodeQL can see (same as memory-facts-capability.js). Panels get pushes
// (#1569) and only poll while those are down; reporters post per step.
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

// #1569: long jobs started outside Mana (benchmarks, merge watchers) report
// in with POST /background-tasks/external[/:id] (tools/mana-task.js). Kept
// in memory: a backend restart forgets them until their next report. One
// that names its pid fails once that process is gone; one without fails
// after EXTERNAL_STALE_MS without a report. Ended ones stay listed for
// EXTERNAL_KEEP_MS. Stop is cooperative: the reporter hears cancelRequested
// on its next report and stops itself; Mana never kills it.
const EXTERNAL_STALE_MS = 10 * 60 * 1000;
const EXTERNAL_KEEP_MS = 60 * 60 * 1000;
const EXTERNAL_STATUSES = new Set(["running", "waiting", "done", "failed"]);
const STEP_STATUSES = new Set(["pending", "in_progress", "done", "skipped", "failed"]);

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

const text = (value, max) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined);

function createExternalTasks({ now = Date.now, isAlive = pidAlive } = {}) {
  const jobs = new Map();
  const open = (job) => job.status === "running" || job.status === "waiting";

  function sweep(t) {
    for (const [id, job] of jobs) {
      if (!open(job)) {
        if (t - job.endedAt > EXTERNAL_KEEP_MS) jobs.delete(id);
      } else if (job.pid ? !isAlive(job.pid) : t - job.reportedAt > EXTERNAL_STALE_MS) {
        Object.assign(job, {
          status: "failed",
          endedAt: t,
          detail: job.pid ? "Its process exited without finishing" : "Stopped reporting",
        });
      }
    }
  }

  // Create or update a job; returns it, or an error message.
  function report(id, body = {}) {
    const t = now();
    let job = jobs.get(id);
    if (!job) {
      if (!text(body.title, 200)) return "title is required";
      job = { id, status: "running", startedAt: t, cancelRequested: false };
      jobs.set(id, job);
    }
    if (text(body.title, 200)) job.title = text(body.title, 200);
    if (EXTERNAL_STATUSES.has(body.status)) {
      const wasOpen = open(job);
      job.status = body.status;
      if (wasOpen && !open(job)) job.endedAt = t;
      if (open(job)) job.endedAt = undefined;
    }
    if ("progress" in body) job.progress = progressOf(Number(body.progress?.done), Number(body.progress?.total), text(body.progress?.unit, 20));
    if (Array.isArray(body.steps)) {
      job.steps = body.steps
        .slice(0, 30)
        .map((s) => ({ title: text(s?.title, 120), status: STEP_STATUSES.has(s?.status) ? s.status : "pending" }))
        .filter((s) => s.title);
    }
    if ("currentAction" in body) job.currentAction = text(body.currentAction, 300);
    if ("detail" in body) job.detail = text(body.detail, 300);
    if (Number.isInteger(body.pid) && body.pid > 0) job.pid = body.pid;
    if (typeof body.cancellable === "boolean") job.cancellable = body.cancellable;
    job.reportedAt = t;
    return job;
  }

  function list() {
    const t = now();
    sweep(t);
    return [...jobs.values()].map((job) => {
      const running = job.status === "running";
      return {
        id: `external:${job.id}`,
        kind: "external",
        title: job.title,
        status: job.status,
        startedAt: iso(job.startedAt),
        endedAt: iso(job.endedAt),
        progress: job.progress,
        etaSeconds: running && job.progress ? etaSeconds(job.startedAt, job.progress.done, job.progress.total, t) : undefined,
        currentAction: running ? job.currentAction : undefined,
        detail: open(job) && job.cancelRequested ? "Stopping..." : job.detail,
        steps: job.steps?.length ? job.steps : undefined,
        canCancel: open(job) && job.cancellable === true && !job.cancelRequested,
      };
    });
  }

  // true, false (ended, not stoppable, or already asked), or null (no such job).
  function cancel(id) {
    sweep(now());
    const job = jobs.get(id);
    if (!job) return null;
    if (!open(job) || job.cancellable !== true || job.cancelRequested) return false;
    job.cancelRequested = true;
    return true;
  }

  return { report, list, cancel };
}

// #1569: the list pushed as NDJSON lines ({ tasks }) on
// GET /background-tasks/events. One in-process check runs every checkMs
// while anyone listens and sends when the list changed, ignoring what only
// the clock moves (ETAs, countdowns); it also sends every refreshMs
// regardless, so those still tick over and a dead connection shows up.
const PUSH_CHECK_MS = 1000;
const PUSH_REFRESH_MS = 15000;

function changeKey(tasks) {
  return JSON.stringify(tasks.map(({ etaSeconds: _eta, ...task }) => (task.progress?.unit === "ms" ? { ...task, progress: undefined } : task)));
}

function createTaskPush(list, { checkMs = PUSH_CHECK_MS, refreshMs = PUSH_REFRESH_MS, now = Date.now } = {}) {
  const clients = new Set();
  let timer;
  let lastKey = "";
  let sentAt = 0;

  function check() {
    const tasks = list();
    const key = changeKey(tasks);
    if (key === lastKey && now() - sentAt < refreshMs) return;
    lastKey = key;
    sentAt = now();
    const line = `${JSON.stringify({ tasks })}\n`;
    for (const res of clients) res.write(line);
  }

  return {
    // A new listener gets the list now (so does everyone else; harmless).
    add(res) {
      clients.add(res);
      lastKey = "";
      check();
      if (!timer) {
        timer = setInterval(check, checkMs);
        timer.unref?.();
      }
    },
    remove(res) {
      clients.delete(res);
      if (clients.size === 0 && timer) {
        clearInterval(timer);
        timer = undefined;
      }
    },
    check,
  };
}

const collectors = {
  external({ externalTasks }) {
    return externalTasks ? externalTasks.list() : [];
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
    return [...researchJobs.values()].map((job) => ({
      id: `research:${job.id}`,
      kind: "research",
      title: job.question ? `Research: ${job.question}` : "Research",
      status: status[job.status] || "running",
      startedAt: job.startedAt,
      // Sources read is the one step it counts; the rest is indeterminate.
      progress: job.status === "running" && job.progress?.step === "reading" ? progressOf(job.progress.index, job.progress.total, "sources") : undefined,
      detail: job.status === "cancelled" ? "Cancelled" : job.error || job.progress?.label,
      currentAction: job.status === "running" ? sanitizeDescription(job.progress?.label) || undefined : undefined,
      canCancel: job.status === "running" && !job.cancelRequested,
      // #1337: the chat that started it.
      sessionId: job.sessionId || undefined,
      steps: researchSteps(job),
    }));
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
        status: status[st.state] || "failed",
        startedAt: st.startedAt,
        // Rounds out of goal mode's cap: she may finish before it, so no ETA.
        progress: st.state === "running" && st.round > 0 ? progressOf(st.round, st.maxRounds, "rounds") : undefined,
        detail: st.step || undefined,
        currentAction: st.state === "running" ? sanitizeDescription(st.step) || undefined : undefined,
        toolUses: st.log?.length,
        transcript: true,
        canCancel: st.state === "running",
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
    case "external":
      return sources.externalTasks ? sources.externalTasks.cancel(key) : null;
    default:
      return listBackgroundTasks(sources).some((task) => task.id === id) ? false : null;
  }
}

function registerBackgroundTasksRoutes(app, context = {}) {
  const sources = context.backgroundTaskSources || {};
  const { checkAdminAuth } = context;
  if (typeof checkAdminAuth !== "function") throw new Error("background tasks need checkAdminAuth");

  app.get("/background-tasks", backgroundTasksRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    return res.json({ tasks: listBackgroundTasks(sources) });
  });

  const push = createTaskPush(() => listBackgroundTasks(sources));
  app.get("/background-tasks/events", backgroundTasksRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
    push.add(res);
    req.on("close", () => push.remove(res));
  });

  if (sources.externalTasks) {
    app.post(["/background-tasks/external", "/background-tasks/external/:id"], backgroundTasksRateLimiter, (req, res) => {
      if (!checkAdminAuth(req, res)) return;
      const id = req.params.id || crypto.randomUUID().slice(0, 8);
      if (!/^[\w.-]{1,64}$/.test(id)) return res.status(400).json({ error: "id must be 1-64 letters, digits, '.', '_' or '-'" });
      const job = sources.externalTasks.report(id, req.body || {});
      if (typeof job === "string") return res.status(400).json({ error: job });
      // A change shows up on the next push check; send it now instead.
      push.check();
      return res.json({ id, taskId: `external:${id}`, cancelRequested: job.cancelRequested });
    });
  }

  app.get("/background-tasks/:id/transcript", backgroundTasksRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    const transcript = backgroundTaskTranscript(sources, req.params.id);
    if (!transcript) return res.status(404).json({ error: "no transcript for that task" });
    return res.json(transcript);
  });

  app.post("/background-tasks/:id/cancel", backgroundTasksRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    const cancelled = cancelBackgroundTask(sources, req.params.id);
    if (cancelled === null) return res.status(404).json({ error: "no such background task" });
    if (!cancelled) return res.status(409).json({ error: "that task can't be cancelled now" });
    return res.json({ ok: true });
  });
}

const backgroundTasksCapability = {
  key: KEY,
  registerRoutes: registerBackgroundTasksRoutes,
};

module.exports = {
  backgroundTaskTranscript,
  backgroundTasksCapability,
  cancelBackgroundTask,
  createExternalTasks,
  createTaskPush,
  etaSeconds,
  listBackgroundTasks,
  registerBackgroundTasksRoutes,
  researchSteps,
};
