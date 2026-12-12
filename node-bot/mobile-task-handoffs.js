const rateLimit = require("express-rate-limit");
const { resolvePairedDevice } = require("./admin-key");
const { sanitizeBridgeOutput } = require("./bridge-output-sanitizer");
const { pauseBackgroundTask } = require("./capabilities/background-tasks-capability");

const handoffRateLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

function taskTitle(value, fallback) {
  if (typeof value !== "string") return fallback;
  return sanitizeBridgeOutput(value).replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, " ")
    .trim().slice(0, 160) || fallback;
}

function listPausedHandoffs(sources) {
  const tasks = [];
  for (const job of sources.researchJobs?.values() ?? []) {
    if (job.status === "running" && !job.cancelRequested && job.gate?.pauseId) {
      tasks.push({
        id: `research:${job.id}`,
        pauseId: job.gate.pauseId,
        kind: "research",
        title: taskTitle(job.question, "Deep Research"),
      });
    }
  }
  const work = sources.selfWork?.();
  const pauseId = work?.getPauseId?.();
  if (pauseId) {
    const task = work.status();
    tasks.push({
      id: "self-work",
      pauseId,
      kind: "self-work",
      title: taskTitle(`#${task.issue}: ${task.title}`, "Self-work"),
    });
  }
  return tasks;
}

function registerMobileTaskHandoffs(router, { requireAuth, deviceStore, backgroundTaskSources = {} }) {
  // The PWA passcode session and explicit device pairing are both required.
  // Satellite tokens never gain access to the phone hand-back endpoints.
  function requirePairedPhone(req, res, next) {
    const device = resolvePairedDevice(req, deviceStore);
    if (device?.deviceType !== "mobile") {
      return res.status(403).json({ error: "paired_phone_required" });
    }
    return next();
  }

  function noStore(_req, res, next) {
    res.set("Cache-Control", "no-store");
    next();
  }

  router.get("/tasks/paused", noStore, handoffRateLimiter, requireAuth, requirePairedPhone, (_req, res) => {
    res.json({ tasks: listPausedHandoffs(backgroundTaskSources) });
  });

  router.post("/tasks/resume", noStore, handoffRateLimiter, requireAuth, requirePairedPhone, (req, res) => {
    const { id, pauseId, note } = req.body || {};
    if (typeof id !== "string" || id.length > 200 || typeof pauseId !== "string" || pauseId.length > 64 ||
        (note !== undefined && (typeof note !== "string" || note.length > 4000))) {
      return res.status(400).json({ error: "Invalid task, pause, or note." });
    }
    // Check the current pause and resume synchronously. A phone that saw a
    // previous pause of the same task must refresh before it can resume it.
    const task = listPausedHandoffs(backgroundTaskSources).find((entry) => entry.id === id && entry.pauseId === pauseId);
    if (!task || !pauseBackgroundTask(backgroundTaskSources, task.id, { resume: true, note })) {
      return res.status(409).json({ error: "This task is no longer at that pause. Refresh to review its current state." });
    }
    return res.json({ ok: true });
  });
}

module.exports = { registerMobileTaskHandoffs };
