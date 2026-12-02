// #1330: Encrypted per-server OAuth token storage for outbound MCP servers.
// Uses Windows DPAPI on win32 (CurrentUser scope) and AES-256-GCM with a
// restrictive local keyfile on macOS/Linux so tokens are never saved in
// plain text and never echoed in logs, /mcp-clients/health, or UI state.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const dpapi = require("./dpapi");

const DPAPI_ENTROPY = "Mana.McpOAuth";

function sanitizeAuthError(message) {
  const raw = String(message || "").trim();
  if (!raw) return null;
  // Redact Bearer / token values if a server error echoed one back.
  return raw
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [redacted]")
    .replace(/(access_token|refresh_token|client_secret)=([^&\s]+)/gi, "$1=[redacted]")
    .slice(0, 240);
}

function createAesSecrets(keyPath) {
  function getKey() {
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    if (fs.existsSync(keyPath)) {
      const hex = fs.readFileSync(keyPath, "utf8").trim();
      const buf = Buffer.from(hex, "hex");
      if (buf.length === 32) return buf;
    }
    const fresh = crypto.randomBytes(32);
    const tmp = `${keyPath}.tmp`;
    fs.writeFileSync(tmp, `${fresh.toString("hex")}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, keyPath);
    return fresh;
  }

  return {
    protect(plaintext) {
      const key = getKey();
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      const enc = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `aes256gcm:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
    },
    unprotect(blob) {
      const parts = String(blob || "").split(":");
      if (parts.length !== 4 || parts[0] !== "aes256gcm") {
        throw new Error("invalid encrypted OAuth blob");
      }
      const key = getKey();
      const iv = Buffer.from(parts[1], "base64");
      const tag = Buffer.from(parts[2], "base64");
      const enc = Buffer.from(parts[3], "base64");
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
    },
  };
}

function createMcpOAuthStore({
  dataDir,
  secrets = null,
  platform = process.platform,
  now = () => Date.now(),
} = {}) {
  const dir = dataDir || path.join(__dirname, "data", "mcp-client-registry");
  const filePath = path.join(dir, "oauth-tokens.json");
  const aes = createAesSecrets(path.join(dir, ".oauth-key"));
  const activeSecrets =
    secrets ||
    (platform === "win32"
      ? {
          protect: (v) => dpapi.protect(v, DPAPI_ENTROPY),
          unprotect: (b) => dpapi.unprotect(b, DPAPI_ENTROPY),
        }
      : aes);

  const decryptedCache = new Map();

  function ensureDir() {
    fs.mkdirSync(dir, { recursive: true });
  }

  function readEnvelope() {
    ensureDir();
    if (!fs.existsSync(filePath)) return {};
    try {
      const raw = fs.readFileSync(filePath, "utf8").trim();
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeEnvelope(mapObj) {
    ensureDir();
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(mapObj, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }

  function decryptEntry(serverId, blob) {
    if (typeof blob !== "string" || !blob) return null;
    if (decryptedCache.has(blob)) {
      return JSON.parse(JSON.stringify(decryptedCache.get(blob)));
    }
    try {
      const json = activeSecrets.unprotect(blob);
      const parsed = JSON.parse(json);
      if (parsed && typeof parsed === "object") {
        decryptedCache.set(blob, parsed);
        return JSON.parse(JSON.stringify(parsed));
      }
    } catch {
      console.warn(`[Mana] Could not decrypt OAuth tokens for MCP server "${serverId}"; sign in again.`);
    }
    return null;
  }

  function getRecord(serverId) {
    if (!serverId) return null;
    const all = readEnvelope();
    const row = all[serverId];
    if (!row || typeof row !== "object") return null;
    const dec = row.encrypted ? decryptEntry(serverId, row.encrypted) : null;
    return {
      ...(dec || {}),
      lastAuthError: row.lastAuthError || null,
      updatedAt: row.updatedAt || null,
    };
  }

  function saveRecord(serverId, updater) {
    const all = readEnvelope();
    const existing = getRecord(serverId) || {};
    const next = updater({ ...existing });
    const secretPayload = {
      tokens: next.tokens || null,
      clientInformation: next.clientInformation || null,
      codeVerifier: next.codeVerifier || null,
    };
    const encrypted = activeSecrets.protect(JSON.stringify(secretPayload));
    decryptedCache.set(encrypted, secretPayload);
    all[serverId] = {
      encrypted,
      lastAuthError: next.lastAuthError ? sanitizeAuthError(next.lastAuthError) : null,
      updatedAt: new Date(now()).toISOString(),
    };
    writeEnvelope(all);
    return getRecord(serverId);
  }

  function saveTokens(serverId, tokens) {
    if (!tokens || typeof tokens !== "object") {
      throw new Error("tokens object is required");
    }
    const normalized = { ...tokens };
    if (!Number.isFinite(Number(normalized.expires_at)) && Number.isFinite(Number(normalized.expires_in))) {
      normalized.expires_at = now() + Number(normalized.expires_in) * 1000;
    }
    return saveRecord(serverId, (prev) => ({
      ...prev,
      tokens: normalized,
      lastAuthError: null,
    }));
  }

  function saveClientInformation(serverId, clientInformation) {
    return saveRecord(serverId, (prev) => ({
      ...prev,
      clientInformation: clientInformation || null,
    }));
  }

  function saveCodeVerifier(serverId, codeVerifier) {
    return saveRecord(serverId, (prev) => ({
      ...prev,
      codeVerifier: codeVerifier ? String(codeVerifier) : null,
    }));
  }

  function getCodeVerifier(serverId) {
    return getRecord(serverId)?.codeVerifier || null;
  }

  function setLastAuthError(serverId, message) {
    return saveRecord(serverId, (prev) => ({
      ...prev,
      lastAuthError: sanitizeAuthError(message),
    }));
  }

  function clearTokens(serverId) {
    const all = readEnvelope();
    if (!all[serverId]) return;
    const prev = getRecord(serverId);
    if (prev?.clientInformation) {
      saveRecord(serverId, (rec) => ({
        ...rec,
        tokens: null,
        codeVerifier: null,
        lastAuthError: null,
      }));
    } else {
      delete all[serverId];
      writeEnvelope(all);
    }
  }

  function clearServer(serverId) {
    const all = readEnvelope();
    if (all[serverId]) {
      delete all[serverId];
      writeEnvelope(all);
    }
  }

  function getSafeAuthStatus(serverId, { required = false, authorizing = false } = {}) {
    const rec = getRecord(serverId);
    const tokens = rec?.tokens;
    const hasAccess = Boolean(tokens && typeof tokens.access_token === "string" && tokens.access_token);
    const hasRefreshToken = Boolean(tokens && typeof tokens.refresh_token === "string" && tokens.refresh_token);
    const expiresAtMs = Number.isFinite(Number(tokens?.expires_at)) ? Number(tokens.expires_at) : null;
    const isExpired = Boolean(hasAccess && expiresAtMs !== null && expiresAtMs <= now());

    let status = "none";
    if (authorizing) {
      status = "authorizing";
    } else if (hasAccess && !isExpired) {
      status = "signed_in";
    } else if (hasAccess && isExpired) {
      status = "expired";
    } else if (rec?.lastAuthError && required) {
      status = "expired";
    } else if (required) {
      status = "signed_out";
    }

    return {
      required: Boolean(required || hasAccess),
      status,
      expiresAt: expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : null,
      hasRefreshToken,
      scope: typeof tokens?.scope === "string" ? tokens.scope : null,
      issuer: typeof tokens?.issuer === "string" ? tokens.issuer : null,
      lastAuthError: rec?.lastAuthError || null,
    };
  }

  return {
    filePath,
    getRecord,
    saveTokens,
    saveClientInformation,
    saveCodeVerifier,
    getCodeVerifier,
    setLastAuthError,
    clearTokens,
    clearServer,
    getSafeAuthStatus,
  };
}

module.exports = {
  createMcpOAuthStore,
  sanitizeAuthError,
};
