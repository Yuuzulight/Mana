const rateLimit = require("express-rate-limit");
const { assertSafeProjectPath } = require("../coding-hub/preferences-store");
const { validateSafeRunId } = require("../coding-hub/worktree-manager");

const codingHubRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.MANA_RATE_LIMIT_MAX || 300),
  standardHeaders: true,
  legacyHeaders: false,
});

function sendRunIdError(res, error) {
  const message = error?.message || String(error);
  if (/not found/i.test(message)) {
    return res.status(404).json({ ok: false, error: message });
  }
  if (/not awaiting cloud approval/i.test(message)) {
    return res.status(409).json({ ok: false, error: message });
  }
  return res.status(400).json({ ok: false, error: message });
}

function registerCodingHubRoutes(app, { codingHub, checkAdminAuth }) {
  if (!codingHub) {
    throw new Error("codingHub is required");
  }
  if (typeof checkAdminAuth !== "function") {
    throw new Error("checkAdminAuth is required");
  }

  app.get("/coding-hub/agents", codingHubRateLimiter, async (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const agents = await codingHub.listAgents();
      return res.json({ ok: true, agents });
    } catch (error) {
      return res.status(500).json({ ok: false, error: error?.message || String(error) });
    }
  });

  app.get("/coding-hub/preferences", codingHubRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const projectPath = req.query?.projectPath;
      if (projectPath !== undefined) {
        assertSafeProjectPath(String(projectPath));
        return res.json({
          ok: true,
          preference: codingHub.preferencesStore.get(String(projectPath)),
        });
      }
      return res.json({
        ok: true,
        preferences: codingHub.preferencesStore.list(),
      });
    } catch (error) {
      return res.status(400).json({ ok: false, error: error?.message || String(error) });
    }
  });

  app.put("/coding-hub/preferences", codingHubRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const projectPath = assertSafeProjectPath(req.body?.projectPath);
      const preferredAgent = req.body?.preferredAgent;
      if (
        preferredAgent !== null &&
        preferredAgent !== undefined &&
        preferredAgent !== ""
      ) {
        const normalizedAgent = String(preferredAgent).trim().toLowerCase();
        if (!codingHub.agentRegistry.has(normalizedAgent)) {
          return res.status(400).json({
            ok: false,
            error: `Unknown coding agent: ${preferredAgent}`,
          });
        }
        const preference = codingHub.preferencesStore.set(projectPath, normalizedAgent);
        return res.json({ ok: true, preference });
      }
      codingHub.preferencesStore.set(projectPath, null);
      return res.json({ ok: true, preference: null });
    } catch (error) {
      return res.status(400).json({ ok: false, error: error?.message || String(error) });
    }
  });

  app.post("/coding-hub/runs", codingHubRateLimiter, async (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const body = req.body || {};
      if (body.projectPath !== undefined && body.projectPath !== null) {
        assertSafeProjectPath(body.projectPath);
      }
      const background = body.background === true;
      const run = await codingHub.startRun({
        task: body.task,
        projectPath: body.projectPath,
        requestedAgent: body.agent ?? body.requestedAgent ?? null,
        approvedCloud: body.approvedCloud === true,
        background,
        baseRef: body.baseRef,
        heuristicsInput:
          body.heuristicsInput && typeof body.heuristicsInput === "object"
            ? body.heuristicsInput
            : undefined,
      });
      const status =
        background || run.status === "awaiting_cloud_approval" ? 202 : 200;
      return res.status(status).json({ ok: true, run });
    } catch (error) {
      return res.status(400).json({ ok: false, error: error?.message || String(error) });
    }
  });

  app.get("/coding-hub/runs", codingHubRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    return res.json({ ok: true, runs: codingHub.listRuns() });
  });

  app.get("/coding-hub/runs/:id", codingHubRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const id = validateSafeRunId(req.params.id);
      const run = codingHub.getRun(id);
      if (!run) {
        return res.status(404).json({ ok: false, error: "coding hub run not found" });
      }
      return res.json({ ok: true, run });
    } catch (error) {
      return sendRunIdError(res, error);
    }
  });

  app.post("/coding-hub/runs/:id/approve", codingHubRateLimiter, async (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const id = validateSafeRunId(req.params.id);
      const background = req.body?.background === true;
      const run = await codingHub.approveRun(id, { background });
      return res.status(background ? 202 : 200).json({ ok: true, run });
    } catch (error) {
      return sendRunIdError(res, error);
    }
  });

  app.post("/coding-hub/runs/:id/cancel", codingHubRateLimiter, async (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const id = validateSafeRunId(req.params.id);
      const run = await codingHub.cancelRun(id);
      return res.json({ ok: true, run });
    } catch (error) {
      return sendRunIdError(res, error);
    }
  });
}

module.exports = {
  registerCodingHubRoutes,
  codingHubRateLimiter,
};
