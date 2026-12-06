const { randomUUID } = require("node:crypto");
const { createPauseGate } = require("../utils/pause-gate");
const {
  ValidationError,
  optionalInteger,
  optionalString,
  requireString,
  sendValidationError,
} = require("../request-validation");
const {
  MAX_PER_DOMAIN_CAP,
  MAX_SOURCES_CAP,
  MAX_SUB_QUERIES_CAP,
  MAX_TOTAL_MS_CAP,
  MAX_REFLECT_CYCLES_CAP,
  runDeepResearch: defaultRunDeepResearch,
} = require("../tools/deep-research");

const KEY = "deepResearch";
const DEFAULT_JOB_TTL_MS = 10 * 60 * 1000;

// In-memory job store: research runs are bounded (a few minutes at most,
// see tools/deep-research.js's clamps) and local-first, so there's no need
// to persist jobs across a backend restart -- the UI just polls for
// progress while a job is in flight. Finished jobs are pruned after a TTL
// so the map doesn't grow for the lifetime of the process.
function createResearchJobStore() {
  return new Map();
}

function envInteger(env, name) {
  const raw = env[name];
  if (typeof raw !== "string" || !raw.trim()) {
    return undefined;
  }
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

// Also the Background tasks panel's Cancel (#1124).
function cancelResearchJob(job) {
  if (job.status === "running" && !job.cancelRequested) {
    job.cancelRequested = true;
    job.progress = { step: "cancelling", label: "Cancelling..." };
    job.gate?.release(); // a paused job wakes up to stop
  }
}

// #491: hold a running job at its next stage so the user can step in, then
// let it go on; a note given on resume is taken into account in the report.
function pauseResearchJob(job) {
  return Boolean(job.status === "running" && !job.cancelRequested && job.gate?.pause());
}
function resumeResearchJob(job, note) {
  return Boolean(job.status === "running" && job.gate?.resume(note));
}

function registerDeepResearchRoutes(app, context = {}) {
  const env = context.env || process.env;
  const searchWeb = context.searchWeb;
  const fetchPage = context.fetchPage;
  const synthesize = context.synthesize;
  const decompose = context.decompose;
  const reflect = context.reflect;
  const compress = context.compress;
  const acpMemoryStore = context.acpMemoryStore;
  const jobs = context.jobs || createResearchJobStore();
  const runDeepResearch = context.runDeepResearch || defaultRunDeepResearch;
  const makeJobId = context.makeJobId || (() => randomUUID());
  const now = context.now || (() => new Date().toISOString());
  const jobTtlMs =
    Number(context.jobTtlMs) ||
    envInteger(env, "MANA_RESEARCH_JOB_TTL_MS") ||
    DEFAULT_JOB_TTL_MS;
  // Persistent per-machine defaults; per-request body values still win, and
  // tools/deep-research.js clamps everything to its hard caps regardless.
  const envMaxSources = envInteger(env, "MANA_RESEARCH_MAX_SOURCES");
  const envMaxTotalMs = envInteger(env, "MANA_RESEARCH_MAX_TOTAL_MS");
  const envMaxSubQueries = envInteger(env, "MANA_RESEARCH_MAX_SUB_QUERIES");
  const envMaxPerDomain = envInteger(env, "MANA_RESEARCH_MAX_PER_DOMAIN");
  const envMaxReflectCycles = envInteger(env, "MANA_RESEARCH_MAX_REFLECT_CYCLES");

  // Fire-and-forget, mirroring server.js's recordChatTurn: a research report
  // is just another chat turn once it's done, so it replays in session
  // history and future turns can refer back to it. Only persisted on a
  // clean finish -- cancelled/errored jobs have nothing worth remembering.
  function recordResearchTurn(sessionId, question, report) {
    if (!sessionId || !acpMemoryStore || typeof acpMemoryStore.appendTurn !== "function") {
      return;
    }
    acpMemoryStore
      .appendTurn({ sessionId, user: question, assistant: report })
      .catch((memErr) =>
        console.warn(
          "Failed to append research turn to ACP memory:",
          memErr?.message || memErr,
        ),
      );
  }

  // Issue #423: issue #77 already makes the model end a report with a line
  // starting with "Note:" when it found a genuine staleness/gap/conflict --
  // that structured marker is reused here rather than re-detecting staleness,
  // so only the reports that actually earned a caveat trigger a toast.
  function notifyIfStale(question, report) {
    if (typeof report !== "string") return;
    // Only the report's own trailing line counts -- matching anywhere in the
    // body would also catch an unrelated "Note:"-prefixed line quoted from a
    // source, which is neither genuine nor the text we'd want to show.
    const lastLine = report.trim().split("\n").pop();
    if (!/^Note:/.test(lastLine)) return;
    require("../tray-notifier")
      .notifyTray({
        type: "research",
        title: `Research: ${question}`,
        text: lastLine,
        at: new Date().toISOString(),
      })
      .catch(() => {});
  }

  function scheduleJobCleanup(jobId) {
    const timer = setTimeout(() => {
      jobs.delete(jobId);
    }, jobTtlMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
  }

  app.post("/research/start", (req, res) => {
    try {
      const question = requireString(req.body?.question, "question");
      const sessionId = optionalString(req.body?.sessionId, "sessionId", null);
      const maxSources = optionalInteger(req.body?.maxSources, "maxSources", {
        min: 1,
        max: MAX_SOURCES_CAP,
        defaultValue: envMaxSources,
      });
      const maxTotalMs = optionalInteger(req.body?.maxTotalMs, "maxTotalMs", {
        min: 5000,
        max: MAX_TOTAL_MS_CAP,
        defaultValue: envMaxTotalMs,
      });
      const maxSubQueries = optionalInteger(
        req.body?.maxSubQueries,
        "maxSubQueries",
        {
          min: 1,
          max: MAX_SUB_QUERIES_CAP,
          defaultValue: envMaxSubQueries,
        },
      );
      const maxPerDomain = optionalInteger(
        req.body?.maxPerDomain,
        "maxPerDomain",
        {
          min: 1,
          max: MAX_PER_DOMAIN_CAP,
          defaultValue: envMaxPerDomain,
        },
      );
      const maxReflectCycles = optionalInteger(
        req.body?.maxReflectCycles,
        "maxReflectCycles",
        {
          min: 0,
          max: MAX_REFLECT_CYCLES_CAP,
          defaultValue: envMaxReflectCycles,
        },
      );

      if (typeof synthesize !== "function") {
        return res
          .status(503)
          .json({ error: "Deep research is not configured (no local model reply function available)" });
      }

      const jobId = makeJobId();
      const job = {
        id: jobId,
        // #1124: the Background tasks panel's title for it.
        question,
        status: "running",
        cancelRequested: false,
        gate: createPauseGate(),
        progress: { step: "starting", label: "Starting research..." },
        result: null,
        error: null,
        startedAt: now(),
        sessionId,
      };
      jobs.set(jobId, job);
      // #1337: the chat that started it hears when it ends (not on a cancel).
      const ended = (status) =>
        context.onBackgroundTaskDone?.({ sessionId, taskId: `research:${jobId}`, title: `Research: ${question}`, status });

      runDeepResearch(question, {
        maxSources,
        maxTotalMs,
        maxSubQueries,
        maxPerDomain,
        maxReflectCycles,
        searchWeb,
        fetchPage,
        synthesize,
        decompose,
        reflect,
        compress,
        isCancelled: () => job.cancelRequested,
        pauseGate: job.gate,
        onProgress: (progress) => {
          job.progress = progress;
        },
      })
        .then((result) => {
          // A cancel that lands during the final (unabortable) synthesis
          // call still wins: the user asked to stop, so the result is
          // discarded for predictability.
          if (job.cancelRequested) {
            job.status = "cancelled";
          } else {
            job.status = "done";
            job.result = result;
            recordResearchTurn(sessionId, question, result.report);
            notifyIfStale(question, result.report);
            ended("done");
          }
          scheduleJobCleanup(jobId);
        })
        .catch((error) => {
          if (error && error.name === "ResearchCancelledError") {
            job.status = "cancelled";
          } else {
            job.status = "error";
            job.error = error.message || String(error);
            ended("failed");
          }
          scheduleJobCleanup(jobId);
        });

      return res.status(202).json({ jobId, status: job.status, progress: job.progress });
    } catch (e) {
      if (e instanceof ValidationError) {
        return sendValidationError(res, e);
      }
      console.error(e);
      return res.status(500).json({ error: String(e) });
    }
  });

  app.get("/research/:jobId", (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: "research job not found" });
    }
    return res.json({
      id: job.id,
      status: job.status,
      cancelRequested: job.cancelRequested,
      paused: Boolean(job.gate?.paused),
      progress: job.progress,
      result: job.result,
      error: job.error,
      startedAt: job.startedAt,
    });
  });

  // Cancellation is checked between research steps (see
  // tools/deep-research.js) -- an in-flight page fetch or the synthesis LLM
  // call finishes first, then the job stops. Idempotent: cancelling a
  // finished job just reports its current state.
  app.post("/research/:jobId/cancel", (req, res) => {
    const job = jobs.get(req.params.jobId);
    if (!job) {
      return res.status(404).json({ error: "research job not found" });
    }
    cancelResearchJob(job);
    return res.json({
      id: job.id,
      status: job.status,
      cancelRequested: job.cancelRequested,
    });
  });
}

const deepResearchCapability = {
  key: KEY,
  registerRoutes: registerDeepResearchRoutes,
  getHealth: (context = {}) => {
    const configured = typeof context.synthesize === "function";
    return {
      status: configured ? "configured" : "unavailable",
      configured,
      message: configured
        ? "Deep research is available (POST /research/start, GET /research/:jobId, POST /research/:jobId/cancel). Reports are saved to session memory when a sessionId is provided."
        : "Deep research is unavailable: no local model reply function configured.",
    };
  },
};

module.exports = {
  DEFAULT_JOB_TTL_MS,
  cancelResearchJob,
  createResearchJobStore,
  pauseResearchJob,
  resumeResearchJob,
  deepResearchCapability,
  registerDeepResearchRoutes,
};
