function mapPluginHealthStatus(enabled, health) {
  if (!enabled) return "disabled";
  if (!health || typeof health !== "object") return "idle";
  const raw = String(health.status || "").toLowerCase();
  if (
    health.error ||
    raw === "error" ||
    raw === "failed" ||
    raw === "unhealthy" ||
    raw === "unconfigured" ||
    raw === "degraded" ||
    health.configured === false
  ) {
    return "failed";
  }
  if (raw === "connected" || raw === "ready" || raw === "ok" || raw === "healthy" || health.configured === true) {
    return "connected";
  }
  return "idle";
}

function buildConnectorsList({
  mcpClientRegistry = null,
  capabilities = [],
  capabilityContext = {},
  activePluginSettingsStore = null,
} = {}) {
  const connectors = [];
  const mcpServers = mcpClientRegistry
    ? typeof mcpClientRegistry.listServerStatuses === "function"
      ? mcpClientRegistry.listServerStatuses()
      : mcpClientRegistry.listServers()
    : [];

  for (const s of mcpServers) {
    const status = s.status || "disconnected";
    const toolCount = Number.isFinite(s.toolCount) ? s.toolCount : 0;
    const authStatus = s.auth?.status || "none";
    const authMsg =
      authStatus === "expired"
        ? "Sign in expired — sign in again"
        : authStatus === "signed_out"
          ? "Sign in required"
          : null;
    connectors.push({
      kind: "mcp",
      key: s.id,
      name: s.name,
      enabled: true,
      status,
      authStatus,
      message:
        s.lastError ||
        authMsg ||
        (status === "connected" ? `Connected (${toolCount} tool(s))` : "Registered (not connected yet)"),
      toolCount,
      registeredToolCount: Number.isFinite(s.registeredToolCount)
        ? s.registeredToolCount
        : Array.isArray(s.allowedTools)
          ? s.allowedTools.length
          : 0,
      lastSeen: s.lastSeen || null,
      lastError: s.lastError || null,
      transport: s.transport || null,
    });
  }

  for (const capability of capabilities || []) {
    if (!capability?.category) continue;
    const enabled = activePluginSettingsStore
      ? activePluginSettingsStore.isEnabled(capability.key, capability.defaultEnabled !== false)
      : capability.defaultEnabled !== false;
    const health =
      enabled && typeof capability.getHealth === "function"
        ? capability.getHealth(capabilityContext || {})
        : null;
    const status = mapPluginHealthStatus(enabled, health);
    const message = !enabled
      ? `${capability.name || capability.key} is disabled.`
      : String(health?.error || health?.message || (status === "connected" ? "Connected" : "Ready"));
    connectors.push({
      kind: "plugin",
      key: capability.key,
      name: capability.name || capability.key,
      category: capability.category,
      description: capability.description || null,
      enabled,
      status,
      message,
    });
  }

  return connectors;
}

function registerPluginRoutes(context) {
  context.app.get("/plugins", (req, res) => {
    const grouped = {};
    for (const capability of context.capabilities) {
      if (!capability.category) continue;
      const bucket = grouped[capability.category] || (grouped[capability.category] = []);
      bucket.push({
        key: capability.key,
        name: capability.name || capability.key,
        description: capability.description || null,
        enabled: context.activePluginSettingsStore.isEnabled(
          capability.key,
          capability.defaultEnabled !== false,
        ),
      });
    }
    return res.json({ ok: true, plugins: grouped });
  });

  context.app.get("/connectors", (req, res) => {
    try {
      return res.json({ ok: true, connectors: buildConnectorsList(context) });
    } catch (e) {
      console.error(e);
      return res.status(500).json({ ok: false, error: String(e) });
    }
  });

  context.app.post("/plugins/:key/enabled", (req, res) => {
    const capability = context.capabilities.find(
      (c) => c.category && c.key === req.params.key,
    );
    if (!capability) {
      return res.status(404).json({ ok: false, error: "no such plugin" });
    }
    const { enabled } = req.body || {};
    if (typeof enabled !== "boolean") {
      return res.status(400).json({ ok: false, error: "enabled must be a boolean" });
    }
    const resolved = context.activePluginSettingsStore.setEnabled(capability.key, enabled);
    return res.json({ ok: true, key: capability.key, enabled: resolved });
  });
}

module.exports = { registerPluginRoutes, buildConnectorsList };
