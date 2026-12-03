// Cloud Sync Capability (#496, #559) — wires cloud-sync-plugin into Mana's capability system.
const rateLimit = require("express-rate-limit");

// The app-wide limiter in server.js covers these too; CodeQL can't see it
// through registerRoutes.
const cloudSyncRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.MANA_RATE_LIMIT_MAX || 300),
  standardHeaders: true,
  legacyHeaders: false,
});

function loadCloudSyncPlugin() {
  return require("../../plugins/cloud-sync-plugin/src/index.js");
}

function getPluginInstance(options, context) {
  if (context?.cloudSyncPlugin) return context.cloudSyncPlugin;
  if (options?.plugin) return options.plugin;
  const mod = loadCloudSyncPlugin();
  return mod?.cloudSyncPlugin || null;
}

function requireAdmin(context, req, res) {
  if (typeof context?.checkAdminAuth === "function") {
    return context.checkAdminAuth(req, res);
  }
  return true;
}

function createCloudSyncCapability(options = {}) {
  const key = options.key || "@mana/cloud-sync";
  const name = options.name || "Cloud Sync";
  const description = options.description || "Virtual drive integration for Google Drive, Dropbox, and OneDrive";

  return {
    key,
    name,
    description,
    category: "Cloud Storage", // Groups it in GET /plugins under this label
    defaultEnabled: false, // Disabled by default (user opt-in)

    /**
     * Registers API routes for cloud sync operations.
     */
    registerRoutes(app, context = {}) {
      const pluginSettingsStore = context.pluginSettingsStore;
      if (!pluginSettingsStore) return;

      const resolvePlugin = (res) => {
        try {
          const instance = getPluginInstance(options, context);
          if (!instance) {
            res.status(500).json({ error: "Cloud sync instance not initialized" });
            return null;
          }
          return instance;
        } catch (err) {
          res.status(500).json({ error: `Cloud sync plugin not found: ${err.message}` });
          return null;
        }
      };

      app.get("/cloud-sync/status", cloudSyncRateLimiter, async (req, res) => {
        try {
          const cloudSync = resolvePlugin(res);
          if (!cloudSync) return;
          const status = await cloudSync.getStatus();
          return res.json(status);
        } catch (error) {
          console.error("[CloudSyncCapability] Status check failed:", error.message);
          return res.status(500).json({ error: `Failed to get status: ${error.message}` });
        }
      });

      app.post("/cloud-sync/authenticate", cloudSyncRateLimiter, async (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const { providerName, options: authOptions = {} } = req.body || {};
          if (!providerName || typeof providerName !== "string") {
            return res.status(400).json({ error: "Provider name is required" });
          }

          const cloudSync = resolvePlugin(res);
          if (!cloudSync) return;

          try {
            const result = await cloudSync.authenticate(providerName, authOptions);
            return res.json(result);
          } catch (error) {
            console.error("[CloudSyncCapability] Authentication failed:", error.message);
            return res.status(400).json({ error: `Authentication failed: ${error.message}` });
          }
        } catch (error) {
          console.error("[CloudSyncCapability] Auth endpoint error:", error.message);
          return res.status(500).json({ error: `Server error: ${error.message}` });
        }
      });

      app.post("/cloud-sync/refresh", cloudSyncRateLimiter, async (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const { providerName } = req.body || {};
          if (!providerName || typeof providerName !== "string") {
            return res.status(400).json({ error: "Provider name is required" });
          }

          const cloudSync = resolvePlugin(res);
          if (!cloudSync) return;

          try {
            const result = await cloudSync.refresh(providerName);
            return res.json({ success: true, message: `Refreshed ${providerName}`, ...result });
          } catch (error) {
            console.error("[CloudSyncCapability] Refresh failed:", error.message);
            return res.status(400).json({ error: `Refresh failed: ${error.message}` });
          }
        } catch (error) {
          console.error("[CloudSyncCapability] Refresh endpoint error:", error.message);
          return res.status(500).json({ error: `Server error: ${error.message}` });
        }
      });

      app.post("/cloud-sync/disconnect", cloudSyncRateLimiter, async (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const { providerName } = req.body || {};
          if (!providerName || typeof providerName !== "string") {
            return res.status(400).json({ error: "Provider name is required" });
          }

          const cloudSync = resolvePlugin(res);
          if (!cloudSync) return;

          try {
            return res.json(cloudSync.disconnect(providerName));
          } catch (error) {
            return res.status(400).json({ error: error.message });
          }
        } catch (error) {
          return res.status(500).json({ error: `Server error: ${error.message}` });
        }
      });

      app.get("/cloud-sync/list", cloudSyncRateLimiter, async (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const { providerName, folderPath, path: queryPath } = req.query || {};
          const cloudSync = resolvePlugin(res);
          if (!cloudSync) return;

          try {
            const targetFolder = folderPath || queryPath || "/";
            const result = await cloudSync.listFiles(providerName || undefined, targetFolder, req.query || {});
            return res.json(result);
          } catch (error) {
            console.error("[CloudSyncCapability] List failed:", error.message);
            return res.status(400).json({ error: `List failed: ${error.message}` });
          }
        } catch (error) {
          console.error("[CloudSyncCapability] List endpoint error:", error.message);
          return res.status(500).json({ error: `Server error: ${error.message}` });
        }
      });

      app.post("/cloud-sync/read", cloudSyncRateLimiter, async (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const { providerName, filePath, fileId, options: readOptions = {} } = req.body || {};
          const target = filePath || fileId;
          if (!providerName || (!target && !readOptions.fileId && !readOptions.itemId)) {
            return res.status(400).json({ error: "Provider name and file path are required" });
          }

          const cloudSync = resolvePlugin(res);
          if (!cloudSync) return;

          try {
            const result = await cloudSync.readFile(providerName, target, readOptions);
            if (result && typeof result === "object") {
              delete result.resolved;
            }
            return res.json(result);
          } catch (error) {
            console.error("[CloudSyncCapability] Read failed:", error.message);
            return res.status(400).json({ error: `Read failed: ${error.message}` });
          }
        } catch (error) {
          console.error("[CloudSyncCapability] Read endpoint error:", error.message);
          return res.status(500).json({ error: `Server error: ${error.message}` });
        }
      });

      app.post("/cloud-sync/write", cloudSyncRateLimiter, async (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const { providerName, filePath, content, options: writeOptions = {} } = req.body || {};
          if (!providerName || !filePath || typeof content !== "string") {
            return res.status(400).json({ error: "Provider name, file path, and content are required" });
          }

          const cloudSync = resolvePlugin(res);
          if (!cloudSync) return;

          try {
            const result = await cloudSync.writeFile(providerName, filePath, content, writeOptions);
            return res.json({ success: true, message: `Wrote ${filePath} to ${providerName}`, ...result });
          } catch (error) {
            console.error("[CloudSyncCapability] Write failed:", error.message);
            return res.status(400).json({ error: `Write failed: ${error.message}` });
          }
        } catch (error) {
          console.error("[CloudSyncCapability] Write endpoint error:", error.message);
          return res.status(500).json({ error: `Server error: ${error.message}` });
        }
      });

      app.post("/cloud-sync/delete", cloudSyncRateLimiter, async (req, res) => {
        if (!requireAdmin(context, req, res)) return;
        try {
          const { providerName, filePath, fileId, options: deleteOptions = {} } = req.body || {};
          const target = filePath || fileId;
          if (!providerName || (!target && !deleteOptions.fileId && !deleteOptions.itemId)) {
            return res.status(400).json({ error: "Provider name and file path are required" });
          }

          const cloudSync = resolvePlugin(res);
          if (!cloudSync) return;

          try {
            const result = await cloudSync.deleteFile(providerName, target, deleteOptions);
            return res.json({ success: true, message: `Deleted ${target} from ${providerName}`, ...result });
          } catch (error) {
            console.error("[CloudSyncCapability] Delete failed:", error.message);
            return res.status(400).json({ error: `Delete failed: ${error.message}` });
          }
        } catch (error) {
          console.error("[CloudSyncCapability] Delete endpoint error:", error.message);
          return res.status(500).json({ error: `Server error: ${error.message}` });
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
          message: "Cloud sync is disabled. Enable it in Settings > Plugins to access virtual drive features.",
        };
      }

      try {
        const cloudSync = getPluginInstance(options, context);
        if (!cloudSync) {
          return {
            status: "error",
            configured: true,
            message: "Cloud sync instance not initialized.",
          };
        }

        const status = cloudSync.getStatus();
        let mountedCount = 0;
        for (const info of Object.values(status)) {
          if (info?.mounted) mountedCount++;
        }

        return {
          status: "healthy",
          configured: true,
          mountedProviders: mountedCount,
          totalProviders: Object.keys(status).length,
          message: `Cloud sync is ready. ${mountedCount} provider(s) mounted and active.`,
        };
      } catch (error) {
        return {
          status: "degraded",
          configured: true,
          message: `Cloud sync detected but unable to verify connection: ${error.message}`,
        };
      }
    },

    /**
     * Optional: contribute context when user mentions cloud files in chat.
     */
    contributePromptContext(text, context = {}) {
      const pluginSettingsStore = context?.pluginSettingsStore;
      if (!pluginSettingsStore || !pluginSettingsStore.isEnabled(key, false)) return "";

      try {
        if (/\.(\w+)$|cloud|drive|dropbox|onedrive/i.test(String(text || ""))) {
          const cloudSync = getPluginInstance(options, context);
          const status = cloudSync ? cloudSync.getStatus() : {};
          const connected = Object.entries(status)
            .filter(([, info]) => info?.mounted || info?.authenticated)
            .map(([providerName]) => providerName);

          return [
            "# Cloud Storage Context",
            connected.length > 0
              ? `Connected cloud storage providers: ${connected.join(", ")}.`
              : "Cloud Sync is enabled, with no providers authenticated yet.",
          ].join("\n");
        }
      } catch (error) {
        console.warn("[CloudSyncCapability] Context contribution failed:", error.message);
      }

      return "";
    },
  };
}

// server.js requires this module and passes it straight into
// registerCapabilities(app, [...]), same as every other capability file --
// that expects the capability object itself (with a top-level `key`), not
// the factory, so it's called here rather than exported bare.
module.exports = Object.assign(createCloudSyncCapability(), { createCloudSyncCapability });
