// Scheduled Export Plugin (#560) — real write-back to Notion, Linear, and Jira
// with encrypted credential storage, schedule persistence, and local-only gating.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { refuseIfLocalOnly } = require("../../../node-bot/local-only");
const { createSecretStore, sanitizeErrorMessage } = require("./secret-store");
const notionProvider = require("./providers/notion");
const linearProvider = require("./providers/linear");
const jiraProvider = require("./providers/jira");

const PROVIDERS = Object.freeze(["notion", "linear", "jira"]);
const CADENCE_MINUTES = Object.freeze({
  hourly: 60,
  daily: 1440,
  weekly: 10080,
});
const MAX_HISTORY_ENTRIES = 50;

function normalizeProviderName(providerName) {
  const key = String(providerName || "").trim().toLowerCase();
  if (!PROVIDERS.includes(key)) {
    throw new Error(`Unsupported export provider "${providerName}". Supported: ${PROVIDERS.join(", ")}`);
  }
  return key;
}

class ScheduledExportPlugin {
  constructor(options = {}) {
    this.dataDir =
      options.dataDir ||
      process.env.MANA_SCHEDULED_EXPORT_DATA_DIR ||
      path.join(__dirname, "..", "data");
    this.fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
    this.nowMs = options.now || (() => Date.now());
    this.env = options.env || process.env;
    this.allowPrivateBaseUrl = Boolean(options.allowPrivateBaseUrl);
    this.dataBuilder = typeof options.dataBuilder === "function" ? options.dataBuilder : null;

    this.secretStore = createSecretStore({
      dataDir: this.dataDir,
      dpapiImpl: options.dpapi || null,
      secrets: options.secrets || null,
      platform: options.platform || process.platform,
      now: this.nowMs,
    });

    this.schedulesPath = path.join(this.dataDir, "schedules.json");
    this.historyPath = path.join(this.dataDir, "history.json");
    this._timer = null;
  }

  _readJsonFile(filePath, fallback) {
    if (!fs.existsSync(filePath)) return fallback;
    try {
      const raw = fs.readFileSync(filePath, "utf8").trim();
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  _writeJsonFile(filePath, value) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }

  _appendHistory(entry) {
    const current = this._readJsonFile(this.historyPath, []);
    const list = Array.isArray(current) ? current : [];
    list.unshift(entry);
    const trimmed = list.slice(0, MAX_HISTORY_ENTRIES);
    this._writeJsonFile(this.historyPath, trimmed);
    return entry;
  }

  getHistory(limit = 20) {
    const current = this._readJsonFile(this.historyPath, []);
    const list = Array.isArray(current) ? current : [];
    const safeLimit = Math.max(1, Math.min(MAX_HISTORY_ENTRIES, Number(limit) || 20));
    return list.slice(0, safeLimit);
  }

  getStatus() {
    const allMeta = this.secretStore.listMeta();
    const out = {};
    for (const provider of PROVIDERS) {
      const meta = allMeta[provider] || null;
      out[provider] = {
        authenticated: Boolean(meta?.authenticated),
        account: meta?.account || null,
        baseUrl: meta?.baseUrl || null,
        defaultDatabaseId: meta?.defaultDatabaseId || null,
        defaultPageId: meta?.defaultPageId || null,
        defaultTeamId: meta?.defaultTeamId || null,
        defaultProjectKey: meta?.defaultProjectKey || null,
        lastExportAt: meta?.lastExportAt || null,
        lastError: meta?.lastError || null,
      };
    }
    return out;
  }

  async authenticate(providerName, options = {}) {
    const provider = normalizeProviderName(providerName);
    refuseIfLocalOnly(`authenticating scheduled export with ${provider}`, this.env);

    let verification;
    let secretPayload;
    let publicMeta;

    if (provider === "notion") {
      const creds = {
        apiKey: options.apiKey,
        defaultDatabaseId: options.defaultDatabaseId || options.databaseId || null,
        defaultPageId: options.defaultPageId || options.parentPageId || null,
        defaultAppendPageId: options.defaultAppendPageId || options.appendPageId || null,
        titleProperty: options.titleProperty || null,
      };
      verification = await notionProvider.verify(creds, this.fetchImpl);
      secretPayload = creds;
      publicMeta = {
        authenticated: true,
        account: verification.account,
        botId: verification.botId,
        defaultDatabaseId: creds.defaultDatabaseId,
        defaultPageId: creds.defaultPageId,
        lastExportAt: null,
        lastError: null,
      };
    } else if (provider === "linear") {
      const creds = {
        apiKey: options.apiKey,
        defaultTeamId: options.defaultTeamId || options.teamId || null,
      };
      verification = await linearProvider.verify(creds, this.fetchImpl);
      const resolvedTeamId = creds.defaultTeamId || verification.teams?.[0]?.id || null;
      secretPayload = { ...creds, defaultTeamId: resolvedTeamId };
      publicMeta = {
        authenticated: true,
        account: verification.account,
        viewerId: verification.viewerId,
        defaultTeamId: resolvedTeamId,
        teams: verification.teams || [],
        lastExportAt: null,
        lastError: null,
      };
    } else {
      const creds = {
        baseUrl: options.baseUrl,
        email: options.email || null,
        apiToken: options.apiToken || options.apiKey,
        authMode: options.authMode || (options.email ? "basic" : "bearer"),
        defaultProjectKey: options.defaultProjectKey || options.projectKey || null,
        defaultIssueType: options.defaultIssueType || options.issueType || "Task",
      };
      verification = await jiraProvider.verify(creds, this.fetchImpl, {
        allowPrivateBaseUrl: this.allowPrivateBaseUrl,
      });
      secretPayload = { ...creds, baseUrl: verification.baseUrl };
      publicMeta = {
        authenticated: true,
        account: verification.account,
        accountId: verification.accountId,
        baseUrl: verification.baseUrl,
        defaultProjectKey: creds.defaultProjectKey,
        lastExportAt: null,
        lastError: null,
      };
    }

    const saved = this.secretStore.set(provider, secretPayload, publicMeta);
    return {
      ok: true,
      provider,
      authenticated: true,
      account: saved.account,
      meta: saved,
    };
  }

  disconnect(providerName) {
    const provider = normalizeProviderName(providerName);
    this.secretStore.delete(provider);
    return { ok: true, provider, authenticated: false };
  }

  async runExport(providerName, data, options = {}) {
    const provider = normalizeProviderName(providerName);
    refuseIfLocalOnly(`exporting to ${provider}`, this.env);

    const creds = this.secretStore.get(provider);
    if (!creds) {
      throw new Error(`Provider "${provider}" is not authenticated`);
    }

    const exportedAt = this.nowMs();
    try {
      let result;
      if (provider === "notion") {
        result = await notionProvider.exportData(creds, data, options, this.fetchImpl);
      } else if (provider === "linear") {
        result = await linearProvider.exportData(creds, data, options, this.fetchImpl);
      } else {
        result = await jiraProvider.exportData(creds, data, options, this.fetchImpl, {
          allowPrivateBaseUrl: this.allowPrivateBaseUrl,
        });
      }

      this.secretStore.updateMeta(provider, {
        lastExportAt: exportedAt,
        lastError: null,
      });
      this._appendHistory({
        id: crypto.randomUUID(),
        provider,
        ok: true,
        exportedAt,
        mode: result.mode || null,
        targetId: result.id || null,
        identifier: result.identifier || result.key || null,
        url: result.url || null,
        title: result.title || null,
      });

      return {
        ok: true,
        provider,
        exportedAt,
        ...result,
      };
    } catch (err) {
      const safeMsg = sanitizeErrorMessage(err?.message) || "Export failed";
      this.secretStore.updateMeta(provider, {
        lastError: safeMsg,
      });
      this._appendHistory({
        id: crypto.randomUUID(),
        provider,
        ok: false,
        exportedAt,
        error: safeMsg,
      });
      throw err;
    }
  }

  listSchedules() {
    const raw = this._readJsonFile(this.schedulesPath, []);
    return Array.isArray(raw) ? raw : [];
  }

  _saveSchedules(schedules) {
    this._writeJsonFile(this.schedulesPath, schedules);
  }

  createSchedule(input = {}) {
    const provider = normalizeProviderName(input.provider || input.providerName);
    const cadence = String(input.cadence || "daily").trim().toLowerCase();
    const intervalMinutes = Number.isFinite(Number(input.intervalMinutes)) && Number(input.intervalMinutes) > 0
      ? Number(input.intervalMinutes)
      : CADENCE_MINUTES[cadence];
    if (!intervalMinutes) {
      throw new Error(`Invalid cadence "${input.cadence}". Use hourly, daily, weekly, or intervalMinutes.`);
    }

    const now = this.nowMs();
    const schedule = {
      id: crypto.randomUUID(),
      name: String(input.name || `${provider} ${cadence} export`).trim(),
      provider,
      cadence: CADENCE_MINUTES[cadence] ? cadence : "custom",
      intervalMinutes,
      enabled: input.enabled !== false,
      targetOptions: input.targetOptions && typeof input.targetOptions === "object" ? { ...input.targetOptions } : {},
      sourceType: String(input.sourceType || "digest").trim() || "digest",
      customData: input.customData ?? null,
      createdAt: now,
      lastRunAt: null,
      nextRunAt: input.runImmediately ? now : now + intervalMinutes * 60 * 1000,
      lastResult: null,
    };

    const schedules = this.listSchedules();
    schedules.push(schedule);
    this._saveSchedules(schedules);
    return schedule;
  }

  updateSchedule(id, patch = {}) {
    const schedules = this.listSchedules();
    const idx = schedules.findIndex((s) => s.id === id);
    if (idx === -1) return null;

    const current = { ...schedules[idx] };
    if (patch.name !== undefined) current.name = String(patch.name).trim() || current.name;
    if (patch.provider !== undefined) current.provider = normalizeProviderName(patch.provider);
    if (patch.enabled !== undefined) current.enabled = Boolean(patch.enabled);
    if (patch.cadence !== undefined) {
      const c = String(patch.cadence).trim().toLowerCase();
      if (!CADENCE_MINUTES[c]) throw new Error(`Invalid cadence "${patch.cadence}"`);
      current.cadence = c;
      current.intervalMinutes = CADENCE_MINUTES[c];
    }
    if (patch.intervalMinutes !== undefined) {
      const mins = Number(patch.intervalMinutes);
      if (!Number.isFinite(mins) || mins <= 0) throw new Error("intervalMinutes must be positive");
      current.intervalMinutes = mins;
    }
    if (patch.targetOptions && typeof patch.targetOptions === "object") {
      current.targetOptions = { ...patch.targetOptions };
    }
    if (patch.sourceType !== undefined) current.sourceType = String(patch.sourceType).trim() || current.sourceType;
    if (patch.customData !== undefined) current.customData = patch.customData;

    schedules[idx] = current;
    this._saveSchedules(schedules);
    return current;
  }

  deleteSchedule(id) {
    const schedules = this.listSchedules();
    const next = schedules.filter((s) => s.id !== id);
    if (next.length === schedules.length) return false;
    this._saveSchedules(next);
    return true;
  }

  async _buildSchedulePayload(schedule, dataOverride) {
    if (dataOverride !== undefined && dataOverride !== null) return dataOverride;
    if (schedule.customData !== undefined && schedule.customData !== null) return schedule.customData;
    if (this.dataBuilder) {
      const built = await this.dataBuilder(schedule);
      if (built) return built;
    }
    return {
      title: `${schedule.name} (${new Date(this.nowMs()).toISOString().slice(0, 10)})`,
      summary: `Automated ${schedule.cadence} scheduled export (${schedule.sourceType}).`,
    };
  }

  async runScheduleNow(id, dataOverride = null) {
    const schedules = this.listSchedules();
    const idx = schedules.findIndex((s) => s.id === id);
    if (idx === -1) {
      throw new Error(`Schedule "${id}" not found`);
    }

    const schedule = schedules[idx];
    const now = this.nowMs();
    try {
      const payload = await this._buildSchedulePayload(schedule, dataOverride);
      const exportResult = await this.runExport(schedule.provider, payload, schedule.targetOptions || {});
      schedule.lastRunAt = now;
      schedule.nextRunAt = now + schedule.intervalMinutes * 60 * 1000;
      schedule.lastResult = {
        ok: true,
        at: now,
        id: exportResult.id || null,
        url: exportResult.url || null,
      };
      this._saveSchedules(schedules);
      return { ok: true, schedule, result: exportResult };
    } catch (err) {
      const safeMsg = sanitizeErrorMessage(err?.message) || "Scheduled export failed";
      schedule.lastRunAt = now;
      schedule.nextRunAt = now + schedule.intervalMinutes * 60 * 1000;
      schedule.lastResult = {
        ok: false,
        at: now,
        error: safeMsg,
      };
      this._saveSchedules(schedules);
      throw err;
    }
  }

  async runDueSchedules(now = this.nowMs()) {
    const schedules = this.listSchedules();
    const dueIds = schedules
      .filter((s) => s.enabled && typeof s.nextRunAt === "number" && s.nextRunAt <= now)
      .map((s) => s.id);

    const results = [];
    for (const id of dueIds) {
      try {
        const res = await this.runScheduleNow(id);
        results.push({ id, ok: true, result: res.result });
      } catch (err) {
        results.push({
          id,
          ok: false,
          error: sanitizeErrorMessage(err?.message) || "Scheduled export failed",
        });
      }
    }

    return {
      checked: schedules.length,
      ran: results.length,
      results,
    };
  }

  startScheduler(intervalMs = 60_000) {
    if (this._timer) return;
    this._timer = setInterval(() => {
      void this.runDueSchedules().catch((err) => {
        console.warn("[ScheduledExportPlugin] Due schedule pass failed:", err?.message || err);
      });
    }, intervalMs);
    if (typeof this._timer.unref === "function") {
      this._timer.unref();
    }
  }

  stopScheduler() {
    if (!this._timer) return;
    clearInterval(this._timer);
    this._timer = null;
  }
}

function createScheduledExportPlugin(options = {}) {
  return new ScheduledExportPlugin(options);
}

const scheduledExportPlugin = new ScheduledExportPlugin();

module.exports = {
  PROVIDERS,
  CADENCE_MINUTES,
  ScheduledExportPlugin,
  createScheduledExportPlugin,
  scheduledExportPlugin,
};
