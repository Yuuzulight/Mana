// Issue #169: HTTP surface for registering/listing/removing outbound MCP
// servers. Registration itself doesn't return "registered" -- it goes
// through the approval gate (context.approvalGate, already wired into every
// other capability), so the actual result is usually {status: "pending",
// requestId}; the caller then uses the existing /approvals/:id/decide
// route (approval-gate-capability.js) to approve or deny it, same as any
// other gated action.
const rateLimit = require("express-rate-limit");
const {
  ValidationError,
  requireString,
  sendValidationError,
} = require("../request-validation");

const KEY = "mcpClients";

// The app-wide limiter in server.js covers these too; CodeQL can't see it
// through registerRoutes.
const mcpOAuthRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.MANA_RATE_LIMIT_MAX || 300),
  standardHeaders: true,
  legacyHeaders: false,
});

function registerMcpClientRoutes(app, context = {}) {
  const mcpClientRegistry = context.mcpClientRegistry;

  app.get("/mcp-clients/servers", (req, res) => {
    try {
      const servers =
        typeof mcpClientRegistry.listServerStatuses === "function"
          ? mcpClientRegistry.listServerStatuses()
          : mcpClientRegistry.listServers();
      return res.json({ servers });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ error: String(e) });
    }
  });

  app.get("/mcp-clients/health", async (req, res) => {
    try {
      const shouldProbe = req.query?.probe === "1" || req.query?.probe === "true";
      if (shouldProbe && typeof mcpClientRegistry.probeAllServers === "function") {
        await mcpClientRegistry.probeAllServers();
      }
      return res.json({ ok: true, ...mcpClientCapability.getHealth({ mcpClientRegistry }) });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  app.post("/mcp-clients/servers/:id/check", async (req, res) => {
    try {
      const id = requireString(req.params?.id, "id");
      if (typeof mcpClientRegistry.probeServer !== "function") {
        return res.status(501).json({ error: "server probe not supported" });
      }
      const server = await mcpClientRegistry.probeServer(id);
      if (!server) {
        return res.status(404).json({ error: "no registered MCP server matches that id" });
      }
      return res.json({ ok: true, server });
    } catch (e) {
      if (e instanceof ValidationError) return sendValidationError(res, e);
      return res.status(400).json({ error: e.message || String(e) });
    }
  });

  app.post("/mcp-clients/servers/:id/disconnect", (req, res) => {
    try {
      const id = requireString(req.params?.id, "id");
      const existing = mcpClientRegistry.getServer?.(id);
      if (!existing) {
        return res.status(404).json({ error: "no registered MCP server matches that id" });
      }
      mcpClientRegistry.disconnect?.(id);
      const updated =
        typeof mcpClientRegistry.listServerStatuses === "function"
          ? mcpClientRegistry.listServerStatuses().find((s) => s.id === id) || existing
          : existing;
      return res.json({ ok: true, server: updated });
    } catch (e) {
      if (e instanceof ValidationError) return sendValidationError(res, e);
      return res.status(400).json({ error: e.message || String(e) });
    }
  });

  app.post("/mcp-clients/servers/:id/oauth/start", mcpOAuthRateLimiter, async (req, res) => {
    try {
      const id = requireString(req.params?.id, "id");
      if (typeof mcpClientRegistry.startServerOAuth !== "function") {
        return res.status(501).json({ error: "OAuth sign-in is not supported" });
      }
      const result = await mcpClientRegistry.startServerOAuth(id);
      if (!result) {
        return res.status(404).json({ error: "no registered MCP server matches that id" });
      }
      return res.json({ ok: true, ...result });
    } catch (e) {
      if (e instanceof ValidationError) return sendValidationError(res, e);
      const statusCode = e?.code === "LOCAL_ONLY" ? 403 : 400;
      return res.status(statusCode).json({ error: e.message || String(e) });
    }
  });

  app.post("/mcp-clients/servers/:id/oauth/disconnect", mcpOAuthRateLimiter, (req, res) => {
    try {
      const id = requireString(req.params?.id, "id");
      if (typeof mcpClientRegistry.signOutServerOAuth !== "function") {
        return res.status(501).json({ error: "OAuth sign-out is not supported" });
      }
      const server = mcpClientRegistry.signOutServerOAuth(id);
      if (!server) {
        return res.status(404).json({ error: "no registered MCP server matches that id" });
      }
      return res.json({ ok: true, server });
    } catch (e) {
      if (e instanceof ValidationError) return sendValidationError(res, e);
      return res.status(400).json({ error: e.message || String(e) });
    }
  });

  app.post("/mcp-clients/servers", async (req, res) => {
    try {
      const name = requireString(req.body?.name, "name");
      const transport = req.body?.transport;
      const allowedTools = req.body?.allowedTools;
      const result = await mcpClientRegistry.registerServer({ name, transport, allowedTools });
      return res.json(result);
    } catch (e) {
      if (e instanceof ValidationError) return sendValidationError(res, e);
      return res.status(400).json({ error: e.message || String(e) });
    }
  });

  app.delete("/mcp-clients/servers/:id", (req, res) => {
    try {
      const id = requireString(req.params?.id, "id");
      const removed = mcpClientRegistry.removeServer(id);
      if (!removed) {
        return res.status(404).json({ error: "no registered MCP server matches that id" });
      }
      return res.json({ ok: true });
    } catch (e) {
      if (e instanceof ValidationError) return sendValidationError(res, e);
      return res.status(400).json({ error: e.message || String(e) });
    }
  });
}

const mcpClientCapability = {
  key: KEY,
  registerRoutes: registerMcpClientRoutes,
  getHealth: (context = {}) => {
    const mcpClientRegistry = context.mcpClientRegistry;
    const servers = mcpClientRegistry
      ? typeof mcpClientRegistry.listServerStatuses === "function"
        ? mcpClientRegistry.listServerStatuses()
        : mcpClientRegistry.listServers()
      : [];
    const count = servers.length;
    const connectedCount = servers.filter((s) => s.status === "connected").length;
    const failedCount = servers.filter((s) => s.status === "failed").length;
    const disconnectedCount = count - connectedCount - failedCount;
    return {
      status: failedCount > 0 ? "degraded" : "configured",
      configured: true,
      message:
        count > 0
          ? `${count} MCP server(s) registered (${connectedCount} connected, ${failedCount} failed).`
          : "No MCP servers registered.",
      count,
      connectedCount,
      failedCount,
      disconnectedCount,
      servers,
    };
  },
};

module.exports = {
  registerMcpClientRoutes,
  mcpClientCapability,
};
