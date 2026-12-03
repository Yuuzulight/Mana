// Cloud Sync Plugin (#559) — Virtual drive integration for Google Drive, Dropbox, and OneDrive
// with encrypted OAuth credential storage and local-only gating.
const path = require("node:path");
const { refuseIfLocalOnly } = require("../../../node-bot/local-only");
const { createSecretStore, sanitizeErrorMessage } = require("./secret-store");
const googleDriveProvider = require("./providers/google-drive");
const dropboxProvider = require("./providers/dropbox");
const onedriveProvider = require("./providers/onedrive");

const PROVIDERS = Object.freeze(["google-drive", "dropbox", "onedrive"]);

const PROVIDER_ALIASES = Object.freeze({
  "google-drive": "google-drive",
  googledrive: "google-drive",
  gdrive: "google-drive",
  google: "google-drive",
  dropbox: "dropbox",
  onedrive: "onedrive",
  "one-drive": "onedrive",
});

const PROVIDER_IMPLS = Object.freeze({
  "google-drive": googleDriveProvider,
  dropbox: dropboxProvider,
  onedrive: onedriveProvider,
});

function normalizeProviderName(providerName) {
  const key = String(providerName || "").trim().toLowerCase();
  const normalized = PROVIDER_ALIASES[key];
  if (!normalized) {
    throw new Error(`Unsupported cloud sync provider "${providerName}". Supported: ${PROVIDERS.join(", ")}`);
  }
  return normalized;
}

class CloudSyncPlugin {
  constructor(options = {}) {
    this.dataDir =
      options.dataDir ||
      process.env.MANA_CLOUD_SYNC_DATA_DIR ||
      path.join(__dirname, "..", "data");
    this.fetchImpl = options.fetchImpl || ((...args) => globalThis.fetch(...args));
    this.nowMs = options.now || (() => Date.now());
    this.env = options.env || process.env;

    this.secretStore = createSecretStore({
      dataDir: this.dataDir,
      dpapiImpl: options.dpapi || null,
      secrets: options.secrets || null,
      platform: options.platform || process.platform,
      now: this.nowMs,
    });
  }

  getStatus() {
    const allMeta = this.secretStore.listMeta();
    const out = {};
    for (const provider of PROVIDERS) {
      const meta = allMeta[provider] || null;
      const authenticated = Boolean(meta?.authenticated);
      out[provider] = {
        authenticated,
        mounted: authenticated,
        account: meta?.account || null,
        email: meta?.email || null,
        expiresAt: meta?.expiresAt || null,
        hasRefreshToken: Boolean(meta?.hasRefreshToken),
        lastSyncAt: meta?.lastSyncAt || null,
        lastError: meta?.lastError || null,
      };
    }
    return out;
  }

  async authenticate(providerName, options = {}) {
    const provider = normalizeProviderName(providerName);
    refuseIfLocalOnly(`authenticating cloud sync with ${provider}`, this.env);

    const impl = PROVIDER_IMPLS[provider];
    let accessToken = String(options.accessToken || options.token || "").trim();
    let refreshToken = options.refreshToken ? String(options.refreshToken).trim() : null;
    const clientId = options.clientId ? String(options.clientId).trim() : null;
    const clientSecret = options.clientSecret ? String(options.clientSecret).trim() : null;
    let expiresAt = options.expiresAt != null ? Number(options.expiresAt) : null;
    if (!expiresAt && options.expiresIn != null) {
      expiresAt = this.nowMs() + Number(options.expiresIn) * 1000;
    }

    if (!accessToken && refreshToken && clientId) {
      const refreshed = await impl.refreshToken(
        { refreshToken, clientId, clientSecret, tenantId: options.tenantId, scope: options.scope },
        this.fetchImpl,
      );
      accessToken = refreshed.accessToken;
      refreshToken = refreshed.refreshToken || refreshToken;
      expiresAt = refreshed.expiresAt || expiresAt;
    }

    const creds = {
      accessToken,
      refreshToken,
      clientId,
      clientSecret,
      tenantId: options.tenantId || null,
      scope: options.scope || null,
      expiresAt,
    };

    const verification = await impl.verify(creds, this.fetchImpl);
    const publicMeta = {
      authenticated: true,
      mounted: true,
      account: verification.account,
      email: verification.email || null,
      expiresAt: expiresAt || null,
      hasRefreshToken: Boolean(refreshToken),
      lastSyncAt: null,
      lastError: null,
    };

    const saved = this.secretStore.set(provider, creds, publicMeta);
    return {
      ok: true,
      provider,
      authenticated: true,
      mounted: true,
      account: saved.account,
      meta: saved,
    };
  }

  async refresh(providerName) {
    const provider = normalizeProviderName(providerName);
    refuseIfLocalOnly(`refreshing cloud sync token for ${provider}`, this.env);

    const creds = this.secretStore.get(provider);
    if (!creds) {
      throw new Error(`Provider "${provider}" is not authenticated`);
    }

    const impl = PROVIDER_IMPLS[provider];
    const refreshed = await impl.refreshToken(creds, this.fetchImpl);

    const updatedSecret = {
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken || creds.refreshToken || null,
      clientId: creds.clientId || null,
      clientSecret: creds.clientSecret || null,
      tenantId: creds.tenantId || null,
      scope: refreshed.scope || creds.scope || null,
      expiresAt: refreshed.expiresAt || null,
    };

    const existingMeta = creds.meta || {};
    const savedMeta = this.secretStore.set(provider, updatedSecret, {
      ...existingMeta,
      authenticated: true,
      mounted: true,
      expiresAt: updatedSecret.expiresAt,
      hasRefreshToken: Boolean(updatedSecret.refreshToken),
      lastError: null,
    });

    return {
      ok: true,
      provider,
      refreshed: true,
      expiresAt: savedMeta.expiresAt || null,
      meta: savedMeta,
    };
  }

  disconnect(providerName) {
    const provider = normalizeProviderName(providerName);
    this.secretStore.delete(provider);
    return { ok: true, provider, authenticated: false, mounted: false };
  }

  _requireCreds(provider) {
    const creds = this.secretStore.get(provider);
    if (!creds) {
      throw new Error(`Provider "${provider}" is not authenticated`);
    }
    return creds;
  }

  async _withProviderCall(provider, operationLabel, fn) {
    refuseIfLocalOnly(`${operationLabel} via ${provider}`, this.env);
    let creds = this._requireCreds(provider);

    // Proactively refresh if token is expired and refresh credentials are available.
    if (
      creds.expiresAt &&
      this.nowMs() >= Number(creds.expiresAt) - 30_000 &&
      creds.refreshToken &&
      creds.clientId
    ) {
      await this.refresh(provider);
      creds = this._requireCreds(provider);
    }

    try {
      const result = await fn(creds);
      this.secretStore.updateMeta(provider, {
        lastSyncAt: this.nowMs(),
        lastError: null,
      });
      return result;
    } catch (err) {
      if (err?.status === 401 && creds.refreshToken && creds.clientId) {
        try {
          await this.refresh(provider);
          const refreshedCreds = this._requireCreds(provider);
          const retryResult = await fn(refreshedCreds);
          this.secretStore.updateMeta(provider, {
            lastSyncAt: this.nowMs(),
            lastError: null,
          });
          return retryResult;
        } catch (retryErr) {
          this.secretStore.updateMeta(provider, {
            lastError: sanitizeErrorMessage(retryErr?.message) || "Cloud sync operation failed",
          });
          throw retryErr;
        }
      }
      this.secretStore.updateMeta(provider, {
        lastError: sanitizeErrorMessage(err?.message) || "Cloud sync operation failed",
      });
      throw err;
    }
  }

  async listFiles(providerName, folderPath = "/", options = {}) {
    if (providerName === undefined || providerName === null || String(providerName).trim() === "") {
      refuseIfLocalOnly("listing cloud sync files", this.env);
      const status = this.getStatus();
      const connected = PROVIDERS.filter((p) => status[p]?.authenticated);
      const providers = {};
      const files = [];
      for (const p of connected) {
        const res = await this.listFiles(p, folderPath, options);
        providers[p] = res;
        for (const f of res.files || []) {
          files.push({ ...f, provider: p });
        }
      }
      return { ok: true, providers, files };
    }

    const provider = normalizeProviderName(providerName);
    const impl = PROVIDER_IMPLS[provider];
    return this._withProviderCall(provider, "listing files", (creds) =>
      impl.listFiles(creds, folderPath, options, this.fetchImpl),
    );
  }

  async readFile(providerName, fileIdOrPath, options = {}) {
    const provider = normalizeProviderName(providerName);
    const impl = PROVIDER_IMPLS[provider];
    return this._withProviderCall(provider, "reading file", (creds) =>
      impl.readFile(creds, fileIdOrPath, options, this.fetchImpl),
    );
  }

  async writeFile(providerName, filePath, content, options = {}) {
    const provider = normalizeProviderName(providerName);
    const impl = PROVIDER_IMPLS[provider];
    return this._withProviderCall(provider, "writing file", (creds) =>
      impl.writeFile(creds, filePath, content, options, this.fetchImpl),
    );
  }

  async deleteFile(providerName, fileIdOrPath, options = {}) {
    const provider = normalizeProviderName(providerName);
    const impl = PROVIDER_IMPLS[provider];
    return this._withProviderCall(provider, "deleting file", (creds) =>
      impl.deleteFile(creds, fileIdOrPath, options, this.fetchImpl),
    );
  }

  // Compatibility aliases matching earlier cloud-sync-capability method calls.
  list(providerName, options = {}) {
    const folderPath = typeof options === "string" ? options : (options?.folderPath || options?.path || "/");
    const opts = typeof options === "object" && options !== null ? options : {};
    return this.listFiles(providerName, folderPath, opts);
  }

  read(providerName, fileIdOrPath, options = {}) {
    return this.readFile(providerName, fileIdOrPath, options);
  }

  write(providerName, filePath, content, options = {}) {
    return this.writeFile(providerName, filePath, content, options);
  }

  delete(providerName, fileIdOrPath, options = {}) {
    return this.deleteFile(providerName, fileIdOrPath, options);
  }
}

function createCloudSyncPlugin(options = {}) {
  return new CloudSyncPlugin(options);
}

const cloudSyncPlugin = new CloudSyncPlugin();

module.exports = {
  PROVIDERS,
  normalizeProviderName,
  CloudSyncPlugin,
  createCloudSyncPlugin,
  cloudSyncPlugin,
};
