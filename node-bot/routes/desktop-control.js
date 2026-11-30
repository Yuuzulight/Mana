// #1333: local-only, admin-gated endpoints for per-session desktop GUI control
// status, enable/disable toggle, per-app allowlist, pause/take-over, and Esc stop.
function registerDesktopControlRoutes(app, { desktopControlSession, checkAdminAuth, isLocalRequest } = {}) {
  const allow = (req, res) => {
    if (typeof isLocalRequest === "function" && !isLocalRequest(req)) {
      res.status(403).json({ error: "this endpoint is only available from this PC" });
      return false;
    }
    if (typeof checkAdminAuth === "function" && !checkAdminAuth(req, res)) {
      return false;
    }
    return true;
  };

  app.get("/desktop-control/status", (req, res) => {
    if (!allow(req, res)) return;
    const sessionId = typeof req.query?.sessionId === "string" ? req.query.sessionId : "default";
    return res.json({ ok: true, ...desktopControlSession.getState(sessionId) });
  });

  app.post("/desktop-control/enable", (req, res) => {
    if (!allow(req, res)) return;
    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId : "default";
    const enabled = Boolean(req.body?.enabled);
    return res.json({ ok: true, ...desktopControlSession.setEnabled(sessionId, enabled) });
  });

  app.post("/desktop-control/allow-app", (req, res) => {
    if (!allow(req, res)) return;
    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId : "default";
    const appName = String(req.body?.app || "").trim();
    if (!appName) return res.status(400).json({ ok: false, error: "app is required" });
    const allowFlag = req.body?.allow !== false;
    const state = allowFlag
      ? desktopControlSession.allowApp(sessionId, appName)
      : desktopControlSession.revokeApp(sessionId, appName);
    return res.json({ ok: true, ...state });
  });

  app.post("/desktop-control/pause", (req, res) => {
    if (!allow(req, res)) return;
    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId : "default";
    const reason = typeof req.body?.reason === "string" ? req.body.reason : "user_input";
    return res.json({ ok: true, ...desktopControlSession.pause(sessionId, reason) });
  });

  app.post("/desktop-control/resume", (req, res) => {
    if (!allow(req, res)) return;
    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId : "default";
    try {
      return res.json({ ok: true, ...desktopControlSession.resume(sessionId) });
    } catch (e) {
      return res.status(400).json({ ok: false, error: e.message });
    }
  });

  app.post("/desktop-control/stop", (req, res) => {
    if (!allow(req, res)) return;
    const sessionId = typeof req.body?.sessionId === "string" ? req.body.sessionId : "default";
    const reason = typeof req.body?.reason === "string" ? req.body.reason : "escape_key";
    return res.json({ ok: true, ...desktopControlSession.stop(sessionId, reason) });
  });
}

module.exports = {
  registerDesktopControlRoutes,
};
