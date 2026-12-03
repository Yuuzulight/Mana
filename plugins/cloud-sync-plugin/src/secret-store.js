// Encrypted per-provider OAuth/token store for cloud-sync-plugin (#559).
// Uses Windows DPAPI on win32 (CurrentUser scope, entropy "Mana.CloudSync") and
// AES-256-GCM with a local keyfile (.cloud-sync-key) on macOS/Linux so tokens
// never sit in plain text on disk. Lazy directory creation only on write.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const dpapi = require("../../../node-bot/dpapi");

const DPAPI_ENTROPY = "Mana.CloudSync";
const SECRET_FIELDS = new Set([
  "accessToken",
  "refreshToken",
  "clientSecret",
  "apiKey",
  "apiToken",
  "password",
  "token",
  "secret",
  "access_token",
  "refresh_token",
  "client_secret",
]);

function sanitizeErrorMessage(message) {
  const raw = String(message || "").trim();
  if (!raw) return null;
  return raw
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, "$1 [redacted]")
    .replace(/(access_token|refresh_token|client_secret|api_key)=([^&\s]+)/gi, "$1=[redacted]")
    .slice(0, 240);
}

function stripSecrets(obj) {
  if (!obj || typeof obj !== "object") return {};
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!SECRET_FIELDS.has(k)) clean[k] = v;
  }
  return clean;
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
        throw new Error("invalid encrypted cloud-sync credential blob");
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

function createSecretStore({
  dataDir,
  dpapiImpl = null,
  secrets = null,
  platform = process.platform,
  now = () => Date.now(),
} = {}) {
  const dir = dataDir || path.join(__dirname, "..", "data");
  const filePath = path.join(dir, "credentials.enc.json");
  const aes = createAesSecrets(path.join(dir, ".cloud-sync-key"));
  const activeDpapi = dpapiImpl || dpapi;
  const activeSecrets =
    secrets ||
    (platform === "win32"
      ? {
          protect: (v) => activeDpapi.protect(v, DPAPI_ENTROPY),
          unprotect: (b) => activeDpapi.unprotect(b, DPAPI_ENTROPY),
        }
      : aes);

  const decryptedCache = new Map();

  function readEnvelope() {
    if (!fs.existsSync(filePath)) return {};
    try {
      const raw = fs.readFileSync(filePath, "utf8").trim();
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeEnvelope(envelope) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(envelope, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }

  function loadRecord(provider) {
    if (decryptedCache.has(provider)) {
      return decryptedCache.get(provider);
    }
    const envelope = readEnvelope();
    const entry = envelope[provider];
    if (!entry || typeof entry !== "object") return null;
    let secret = {};
    if (entry.secret) {
      try {
        secret = JSON.parse(activeSecrets.unprotect(entry.secret));
      } catch {
        return {
          secret: null,
          meta: stripSecrets(entry.meta),
          corrupt: true,
        };
      }
    }
    const rec = {
      secret,
      meta: stripSecrets(entry.meta),
      corrupt: false,
    };
    decryptedCache.set(provider, rec);
    return rec;
  }

  function get(provider) {
    const rec = loadRecord(provider);
    if (!rec || rec.corrupt || !rec.secret) return null;
    return { ...rec.secret, meta: { ...rec.meta } };
  }

  function set(provider, secretPayload, publicMeta = {}) {
    const envelope = readEnvelope();
    const cleanMeta = {
      ...stripSecrets(publicMeta),
      updatedAt: now(),
    };
    const encryptedSecret = activeSecrets.protect(JSON.stringify(secretPayload || {}));
    envelope[provider] = {
      meta: cleanMeta,
      secret: encryptedSecret,
    };
    writeEnvelope(envelope);
    decryptedCache.set(provider, {
      secret: { ...(secretPayload || {}) },
      meta: cleanMeta,
      corrupt: false,
    });
    return { ...cleanMeta };
  }

  function updateMeta(provider, patch = {}) {
    const envelope = readEnvelope();
    const existing = envelope[provider];
    if (!existing || typeof existing !== "object") return null;
    const mergedMeta = {
      ...stripSecrets(existing.meta),
      ...stripSecrets(patch),
      updatedAt: now(),
    };
    envelope[provider] = {
      ...existing,
      meta: mergedMeta,
    };
    writeEnvelope(envelope);
    const cached = decryptedCache.get(provider);
    if (cached) {
      cached.meta = mergedMeta;
    }
    return { ...mergedMeta };
  }

  function remove(provider) {
    decryptedCache.delete(provider);
    const envelope = readEnvelope();
    if (!(provider in envelope)) return false;
    delete envelope[provider];
    writeEnvelope(envelope);
    return true;
  }

  function getMeta(provider) {
    const cached = decryptedCache.get(provider);
    if (cached) return { ...cached.meta };
    const envelope = readEnvelope();
    const entry = envelope[provider];
    if (!entry || typeof entry !== "object") return null;
    return stripSecrets(entry.meta);
  }

  function listMeta() {
    const envelope = readEnvelope();
    const out = {};
    for (const provider of Object.keys(envelope)) {
      const entry = envelope[provider];
      if (entry && typeof entry === "object") {
        out[provider] = stripSecrets(entry.meta);
      }
    }
    return out;
  }

  return {
    filePath,
    get,
    set,
    updateMeta,
    delete: remove,
    getMeta,
    listMeta,
  };
}

module.exports = {
  DPAPI_ENTROPY,
  createSecretStore,
  createAesSecrets,
  sanitizeErrorMessage,
};
