// Scheduled Export Capability (#495, #560) — wires scheduled-export-plugin into Mana's capability system.
const rateLimit = require("express-rate-limit");

// The app-wide limiter in server.js covers these too; CodeQL can't see it
// through registerRoutes.
const scheduledExportRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.MANA_RATE_LIMIT_MAX || 300),
  standardHeaders: true,
  legacyHeaders: false,
});

function loadScheduledExportPlugin() {
  return require("../../plugins/scheduled-export-plugin/src/index.js");
}

function getPluginInstance(options, context) {
  if (context?.scheduledExportPlugin) return context.scheduledExportPlugin;
  if (options?.plugin) return options.plugin;
  const mod = loadScheduledExportPlugin();
  return mod?.scheduledExportPlugin || null;
}

function requireAdmin(context, req, res) {
  if (typeof context?.checkAdminAuth === "function") {
    return context.checkAdminAuth(req, res);
  }
  return true;
}

function createScheduledExportCapability(options = {}) {
  const key = options.key || "@mana/scheduled-export";
  const name = options.name || "Scheduled Export";
  const description = options.description || "Automated write-back to Notion, Linear, and Jira";

  return {
    key,
    name,
    description,
    category: "Automation", // Groups it in GET /plugins under this label
    defaultEnabled: false, // Disabled by default (user opt-in)

    /**
     * Registers API routes for scheduled export operations.
     */
    registerRoutes(app, context = {}) {
      const pluginSettingsStore = context.pluginSettingsStore;
      if (!pluginSettingsStore) return;

      const resolvePlugin = (res) => {
        try {
          const instance = getPluginInstance(options, context);
          if (!instance) {
            res.status(500).json({ error: "Scheduled export instance not initialized" });
            return null;
          }
          return instance;
        } catch (err) {
          res.status(500).json({ error: `Scheduled export plugin not found: ${err.message}` });
          return null;
        }
      };

      app.get("/scheduled-export/status", scheduledExportRateLimiter, async (req, res) => {
        try {
          const scheduledExport = resolvePlugin(res);
          if (!scheduledExport) return;
          const status = await scheduledExport.getStatus();
          return res.json(status);
        } catch (error) {
          console.error("[ScheduledExportCapability] Status check failed:", error.message);
          return res.status(500).json({ error: `Failed to get status: ${error.message}` });
        }
      });

      app.post("/scheduled-export/authenticate", scheduledExportRateLimiter, async (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const { providerName, options: authOptions = {} } = req.body || {};
          if (!providerName || typeof providerName !== "string") {
            return res.status(400).json({ error: "Provider name is required" });
          }

          const scheduledExport = resolvePlugin(res);
          if (!scheduledExport) return;

          try {
            const result = await scheduledExport.authenticate(providerName, authOptions);
            return res.json(result);
          } catch (error) {
            console.error("[ScheduledExportCapability] Authentication failed:", error.message);
            return res.status(400).json({ error: `Authentication failed: ${error.message}` });
          }
        } catch (error) {
          console.error("[ScheduledExportCapability] Auth endpoint error:", error.message);
          return res.status(500).json({ error: `Server error: ${error.message}` });
        }
      });

      app.post("/scheduled-export/disconnect", scheduledExportRateLimiter, async (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const { providerName } = req.body || {};
          if (!providerName || typeof providerName !== "string") {
            return res.status(400).json({ error: "Provider name is required" });
          }

          const scheduledExport = resolvePlugin(res);
          if (!scheduledExport) return;

          try {
            return res.json(scheduledExport.disconnect(providerName));
          } catch (error) {
            return res.status(400).json({ error: error.message });
          }
        } catch (error) {
          return res.status(500).json({ error: `Server error: ${error.message}` });
        }
      });

      app.post("/scheduled-export/export", scheduledExportRateLimiter, async (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const { providerName, data, options: exportOptions = {} } = req.body || {};
          if (!providerName || !data) {
            return res.status(400).json({ error: "Provider name and export data are required" });
          }

          const scheduledExport = resolvePlugin(res);
          if (!scheduledExport) return;

          try {
            const result = await scheduledExport.runExport(providerName, data, exportOptions);
            return res.json(result);
          } catch (error) {
            console.error("[ScheduledExportCapability] Export failed:", error.message);
            return res.status(400).json({ error: `Export failed: ${error.message}` });
          }
        } catch (error) {
          console.error("[ScheduledExportCapability] Export endpoint error:", error.message);
          return res.status(500).json({ error: `Server error: ${error.message}` });
        }
      });

      app.get("/scheduled-export/schedules", scheduledExportRateLimiter, (req, res) => {
        try {
          const scheduledExport = resolvePlugin(res);
          if (!scheduledExport) return;
          return res.json({ ok: true, schedules: scheduledExport.listSchedules() });
        } catch (error) {
          return res.status(500).json({ error: `Failed to list schedules: ${error.message}` });
        }
      });

      app.post("/scheduled-export/schedules", scheduledExportRateLimiter, (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const scheduledExport = resolvePlugin(res);
          if (!scheduledExport) return;
          try {
            const schedule = scheduledExport.createSchedule(req.body || {});
            return res.status(201).json({ ok: true, schedule });
          } catch (error) {
            return res.status(400).json({ error: error.message });
          }
        } catch (error) {
          return res.status(500).json({ error: `Server error: ${error.message}` });
        }
      });

      app.patch("/scheduled-export/schedules/:id", scheduledExportRateLimiter, (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const scheduledExport = resolvePlugin(res);
          if (!scheduledExport) return;
          try {
            const updated = scheduledExport.updateSchedule(req.params.id, req.body || {});
            if (!updated) {
              return res.status(404).json({ error: "Schedule not found" });
            }
            return res.json({ ok: true, schedule: updated });
          } catch (error) {
            return res.status(400).json({ error: error.message });
          }
        } catch (error) {
          return res.status(500).json({ error: `Server error: ${error.message}` });
        }
      });

      app.delete("/scheduled-export/schedules/:id", scheduledExportRateLimiter, (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const scheduledExport = resolvePlugin(res);
          if (!scheduledExport) return;
          const removed = scheduledExport.deleteSchedule(req.params.id);
          if (!removed) {
            return res.status(404).json({ error: "Schedule not found" });
          }
          return res.json({ ok: true, id: req.params.id });
        } catch (error) {
          return res.status(500).json({ error: `Server error: ${error.message}` });
        }
      });

      app.post("/scheduled-export/schedules/:id/run", scheduledExportRateLimiter, async (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const scheduledExport = resolvePlugin(res);
          if (!scheduledExport) return;
          try {
            const result = await scheduledExport.runScheduleNow(req.params.id, req.body?.data ?? null);
            return res.json(result);
          } catch (error) {
            if (/not found/i.test(error.message)) {
              return res.status(404).json({ error: error.message });
            }
            return res.status(400).json({ error: error.message });
          }
        } catch (error) {
          return res.status(500).json({ error: `Server error: ${error.message}` });
        }
      });

      app.get("/scheduled-export/history", scheduledExportRateLimiter, (req, res) => {
        try {
          const scheduledExport = resolvePlugin(res);
          if (!scheduledExport) return;
          const limit = Number(req.query?.limit || 20);
          return res.json({ ok: true, history: scheduledExport.getHistory(limit) });
        } catch (error) {
          return res.status(500).json({ error: `Failed to read export history: ${error.message}` });
        }
      });
    },

    /**
     * Reports health status for the /health endpoint.
     */
    getHealth(context = {}) {
      const pluginSettingsStore = context.pluginSettingsStore;

      if (!pluginSettingsStore || !pluginSettingsStore.isEnabled(key, false)) {
        return {
          status: "disabled",
          configured: false,
          message: "Scheduled export is disabled. Enable it in Settings > Plugins to automate project management syncs.",
        };
      }

      try {
        const scheduledExport = getPluginInstance(options, context);
        if (!scheduledExport) {
          return {
            status: "error",
            configured: true,
            message: "Scheduled export instance not initialized.",
          };
        }

        const status = scheduledExport.getStatus();
        let authenticatedCount = 0;
        for (const info of Object.values(status)) {
          if (info?.authenticated) authenticatedCount++;
        }
        const activeSchedules = Array.isArray(scheduledExport.listSchedules?.())
          ? scheduledExport.listSchedules().filter((s) => s.enabled).length
          : 0;

        return {
          status: "healthy",
          configured: true,
          authenticatedProviders: authenticatedCount,
          totalProviders: Object.keys(status).length,
          activeSchedules,
          message: `Scheduled export is ready. ${authenticatedCount} provider(s) authenticated and ${activeSchedules} schedule(s) active.`,
        };
      } catch (error) {
        return {
          status: "degraded",
          configured: true,
          message: `Scheduled export detected but unable to verify connection: ${error.message}`,
        };
      }
    },

    /**
     * Optional: contribute context when user mentions project management tools in chat.
     */
    contributePromptContext(text, context = {}) {
      const pluginSettingsStore = context?.pluginSettingsStore;
      if (!pluginSettingsStore || !pluginSettingsStore.isEnabled(key, false)) return "";

      try {
        if (/notion|linear|jira|trello|asana/i.test(String(text || ""))) {
          const scheduledExport = getPluginInstance(options, context);
          const status = scheduledExport ? scheduledExport.getStatus() : {};
          const connected = Object.entries(status)
            .filter(([, info]) => info?.authenticated)
            .map(([providerName]) => providerName);

          return [
            "# Scheduled Export Context",
            connected.length > 0
              ? `Connected scheduled-export providers: ${connected.join(", ")}.`
              : "Scheduled export is enabled, with no providers authenticated yet.",
          ].join("\n");
        }
      } catch (error) {
        console.warn("[ScheduledExportCapability] Context contribution failed:", error.message);
      }

      return "";
    },
  };
}

const defaultCapability = createScheduledExportCapability();
defaultCapability.createScheduledExportCapability = createScheduledExportCapability;

module.exports = defaultCapability;
