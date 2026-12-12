const rateLimit = require("express-rate-limit");
const { ADMIN_KEY_REQUIRED_ERROR, isLocalRestartRequest } = require("../admin-key");
const { VALID_INSTALL_TARGETS } = require("../first-run-setup");

const setupRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.MANA_RATE_LIMIT_MAX || 300),
  standardHeaders: true,
  legacyHeaders: false,
});

function statusForSetupError(error) {
  if (!error) return 500;
  if (error.code === "busy") return 409;
  if (error.code === "not_found") return 404;
  if (
    ["invalid_input", "missing_hash", "hash_mismatch", "digest_missing", "invalid_variant"].includes(
      error.code,
    )
  ) {
    return 400;
  }
  if (/not found|must point|does not look|not a valid/i.test(error.message || "")) {
    return 400;
  }
  return 500;
}

function registerSetupRoutes(app, deps = {}) {
  const { firstRunSetup, checkAdminAuth, isLocalAdminRequest } = deps;
  if (!firstRunSetup) {
    throw new Error("firstRunSetup is required");
  }
  if (typeof checkAdminAuth !== "function") {
    throw new Error("checkAdminAuth is required");
  }
  if (typeof isLocalAdminRequest !== "function") {
    throw new Error("isLocalAdminRequest is required");
  }

  function allowLocalSetupMutation(req, res) {
    if (!checkAdminAuth(req, res)) return false;
    if (!isLocalRestartRequest(req)) {
      res.status(403).json({ ok: false, error: "this endpoint is only available from this PC" });
      return false;
    }
    if (!isLocalAdminRequest(req)) {
      res.status(403).json({ ok: false, error: ADMIN_KEY_REQUIRED_ERROR });
      return false;
    }
    return true;
  }

  app.get("/setup/backends", setupRateLimiter, async (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    try {
      const report = await firstRunSetup.detect();
      return res.json({ ok: true, ...report });
    } catch (error) {
      return res.status(500).json({ ok: false, error: error?.message || String(error) });
    }
  });

  app.get("/setup/backends/progress", setupRateLimiter, (req, res) => {
    if (!checkAdminAuth(req, res)) return;
    return res.json({ ok: true, progress: firstRunSetup.getProgress() });
  });

  app.post("/setup/backends/install", setupRateLimiter, async (req, res) => {
    if (!allowLocalSetupMutation(req, res)) return;

    const target = String(req.body?.target || "").trim().toLowerCase();
    const tier = typeof req.body?.tier === "string" ? req.body.tier.trim() : undefined;
    const modelId = typeof req.body?.modelId === "string" ? req.body.modelId.trim() : undefined;
    const background = req.body?.background === true;

    if (!VALID_INSTALL_TARGETS.has(target)) {
      return res.status(400).json({
        ok: false,
        code: "invalid_input",
        error: `Unsupported install target "${req.body?.target || ""}". Expected one of: llama, whisper-bin, whisper-model, gguf.`,
      });
    }

    if (background) {
      const progress = firstRunSetup.getProgress();
      if (progress?.[target]?.state === "running") {
        return res.status(409).json({
          ok: false,
          code: "busy",
          error: `An install for ${target} is already running.`,
        });
      }
      firstRunSetup.install({ target, tier, modelId }).catch((error) => {
        console.warn(`First-run setup install (${target}) failed:`, error?.message || error);
      });
      return res.status(202).json({
        ok: true,
        started: true,
        target,
        progress: firstRunSetup.getProgress(),
      });
    }

    try {
      const result = await firstRunSetup.install({ target, tier, modelId });
      return res.json({ ok: true, started: false, ...result });
    } catch (error) {
      return res.status(statusForSetupError(error)).json({
        ok: false,
        code: error?.code || null,
        error: error?.message || String(error),
      });
    }
  });

  app.post("/setup/backends/configure-detected", setupRateLimiter, async (req, res) => {
    if (!allowLocalSetupMutation(req, res)) return;

    try {
      const result = await firstRunSetup.configureDetected({
        kind: req.body?.kind,
        path: req.body?.path,
        provider: req.body?.provider,
        baseUrl: req.body?.baseUrl,
        model: req.body?.model,
      });
      return res.json(result);
    } catch (error) {
      return res.status(statusForSetupError(error)).json({
        ok: false,
        code: error?.code || null,
        error: error?.message || String(error),
      });
    }
  });
}

module.exports = { registerSetupRoutes };
