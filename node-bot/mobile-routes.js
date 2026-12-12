const express = require("express");
const rateLimit = require("express-rate-limit");
const multer = require("multer");
const path = require("path");
const crypto = require('crypto');

const { hasAdminKey, isLocalRestartRequest, presentedDeviceToken, resolvePairedDevice } = require("./admin-key");
const { createActiveVoiceDevice } = require("./active-voice-device");
const { createMobileAuth } = require("./mobile-auth");
const { registerMobileTaskHandoffs } = require("./mobile-task-handoffs");
const { uploadDestination } = require("./utils/live-dirs");
const { EMOTION_TAGS } = require("./utils/emotion-tags");
const { createMobileMemoryStore } = require("./mobile-memory-store");
const { verifyTotpCode: defaultVerifyTotpCode } = require("./totp");
const {
  ValidationError,
  optionalString,
  requireFile,
  requireString,
  sendValidationError,
} = require("./request-validation");

function createDefaultMobileAuth() {
  return createMobileAuth({
    passcodeHash: process.env.MOBILE_PASSCODE_HASH || "",
    sessionSecret: process.env.MOBILE_SESSION_SECRET || "",
    sessionTtlMs: Number(
      process.env.MOBILE_SESSION_TTL_MS || 12 * 60 * 60 * 1000,
    ),
  });
}

function cleanText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function cleanPositiveInteger(value, fallback) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    return fallback;
  }
  return number;
}

function createUnlockRateLimiter(options = {}) {
  const maxAttempts = cleanPositiveInteger(
    options.maxAttempts || process.env.MOBILE_UNLOCK_MAX_ATTEMPTS,
    5,
  );
  const windowMs = cleanPositiveInteger(
    options.windowMs || process.env.MOBILE_UNLOCK_WINDOW_MS,
    5 * 60 * 1000,
  );
  const now = options.now || Date.now;
  const attempts = options.attempts || new Map();

  function getRecord(key, currentTime) {
    const existing = attempts.get(key);
    if (!existing || existing.expiresAt <= currentTime) {
      const fresh = { count: 0, expiresAt: currentTime + windowMs };
      attempts.set(key, fresh);
      return fresh;
    }
    return existing;
  }

  function keyFor(req) {
    return (
      req.ip ||
      req.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.socket?.remoteAddress ||
      "unknown"
    );
  }

  function isLimited(key) {
    const record = attempts.get(key);
    return Boolean(
      record && record.expiresAt > now() && record.count >= maxAttempts,
    );
  }

  function recordFailure(key) {
    const currentTime = now();
    const record = getRecord(key, currentTime);
    record.count += 1;
    return record.count > maxAttempts;
  }

  function clear(key) {
    attempts.delete(key);
  }

  return {
    clear,
    isLimited,
    keyFor,
    recordFailure,
  };
}

// pairing helpers
function randomToken() {
  return crypto.randomBytes(32).toString('base64url');
}

// Admin auth helper (#670): ADMIN_TOKEN, or the native launcher's per-run
// key from this PC, as Authorization: Bearer <token> or x-admin-token (see
// admin-key.js). Being local is no longer enough on its own.
function adminAuthMiddleware(req, res) {
  // Prefer deps/env when available (registerMobileRoutes will set appEnv from deps.env)
  const appEnv = req.app && req.app.locals && req.app.locals.MOBILE_APP_ENV ? req.app.locals.MOBILE_APP_ENV : process.env;
  const adminToken = (appEnv && appEnv.ADMIN_TOKEN) || process.env.ADMIN_TOKEN || null;
  if (!hasAdminKey(req, { local: isLocalRestartRequest(req), adminToken })) {
    return { ok: false, status: 401, body: { error: 'admin_auth_required' } };
  }
  return { ok: true };
}

// simple in-memory rate limiter per IP for pairing endpoints
class RateLimiter {
  constructor(limit = 5, windowMs = 60 * 1000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.map = new Map();
  }

  allow(ip) {
    const now = Date.now();
    const arr = this.map.get(ip) || [];
    const filtered = arr.filter(ts => ts > now - this.windowMs);
    if (filtered.length >= this.limit) {
      this.map.set(ip, filtered);
      return false;
    }
    filtered.push(now);
    this.map.set(ip, filtered);
    return true;
  }
}

function getRequiredDeps(deps) {
  return {
    mobileAuth: deps.mobileAuth || createDefaultMobileAuth(),
    mobileMemoryStore: deps.mobileMemoryStore || createMobileMemoryStore(),
    buildAssistantReply: deps.buildAssistantReply,
    synthesizeReply: deps.synthesizeReply,
    runWhisper: deps.runWhisper,
    normalizeUploadedAudio: deps.normalizeUploadedAudio,
    cleanupUploadedAudio: deps.cleanupUploadedAudio,
    mobileUnlockRateLimiter:
      deps.mobileUnlockRateLimiter ||
      createUnlockRateLimiter(deps.mobileUnlockRateLimit),
    // Issue #48: opt-in second factor on device pairing (not the daily
    // passcode unlock -- see mobile-auth.js for that). Empty/unset secret
    // means 2FA is off, matching every other mobile-auth secret's
    // env-var-as-config convention (MOBILE_PASSCODE_HASH, MOBILE_SESSION_SECRET).
    mobileTotpSecret:
      deps.mobileTotpSecret !== undefined
        ? deps.mobileTotpSecret
        : process.env.MOBILE_TOTP_SECRET || "",
    verifyTotpCode: deps.verifyTotpCode || defaultVerifyTotpCode,
  };
}

function registerMobileRoutes(app, deps = {}) {
  const router = express.Router();
  const upload = multer({ storage: multer.diskStorage({ destination: uploadDestination }) });
  const {
    mobileAuth,
    mobileMemoryStore,
    buildAssistantReply,
    synthesizeReply,
    runWhisper,
    normalizeUploadedAudio,
    cleanupUploadedAudio,
    mobileUnlockRateLimiter,
    mobileTotpSecret,
    verifyTotpCode,
  } = getRequiredDeps(deps);
  const requireAuth = mobileAuth.requireAuth;

  // pairing support (deviceStore expected in deps)
  const deviceStore = deps.deviceStore || app.locals?.deviceStore; // may be undefined in older setups
  const activeVoiceDevice = deps.activeVoiceDevice || app.locals?.activeVoiceDevice || createActiveVoiceDevice();
  if (app?.locals && !app.locals.activeVoiceDevice) {
    app.locals.activeVoiceDevice = activeVoiceDevice;
  }
  const pairLimiter = new RateLimiter(5, 60 * 1000);
  const isTestContext = process.env.NODE_ENV === "test" || Boolean(process.env.NODE_TEST_CONTEXT);
  const satelliteLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: isTestContext ? Number.MAX_SAFE_INTEGER : Number(process.env.MANA_SATELLITE_RATE_LIMIT_MAX || 120),
    standardHeaders: true,
    legacyHeaders: false,
  });

  function disconnectDeviceConnections(deviceId) {
    try { deps.onDeviceInvalidated?.(deviceId); } catch (_) {}
    try { (deps.trayServer || app.locals?.trayServer)?.disconnectDevice?.(deviceId); } catch (_) {}
    try { (deps.captionServer || app.locals?.captionServer)?.disconnectDevice?.(deviceId); } catch (_) {}
    try { activeVoiceDevice?.clearIfDevice?.(deviceId); } catch (_) {}
  }

  function requireMobileOrDeviceAuth(req, res, next) {
    const dev = resolvePairedDevice(req, deviceStore);
    if (dev) {
      req.pairedDevice = dev;
      deviceStore.updateLastSeen(dev.id);
      return next();
    }
    return requireAuth(req, res, next);
  }

  router.get("/health", (req, res) => {
    return res.json({
      ok: true,
      authConfigured: Boolean(mobileAuth.isConfigured),
      pairingTotpEnabled: Boolean(mobileTotpSecret),
    });
  });

  registerMobileTaskHandoffs(router, { requireAuth, deviceStore, backgroundTaskSources: deps.backgroundTaskSources });

  // pairing: admin creates code (local-only or token-protected)
  router.post('/pair/request', (req, res) => {
    console.log('[mobile] pair/request called, deviceStore?', !!deviceStore);
    const auth = adminAuthMiddleware(req, res);
    if (!auth.ok) return res.status(auth.status).json(auth.body);
    const ip = (req.ip || '').replace('::ffff:', '');
    if (!pairLimiter.allow(ip)) return res.status(429).json({ error: 'rate_limited' });
    if (!deviceStore) return res.status(500).json({ error: 'device_store_not_configured' });
    const { code, expiresAt } = deviceStore.generatePairingCode(5);
    res.json({ code, expiresAt });
  });

  // complete pairing: mobile/satellite provides code and deviceName
  router.post('/pair/complete', express.json(), (req, res) => {
    const ip = (req.ip || '').replace('::ffff:', '');
    if (!pairLimiter.allow(ip)) return res.status(429).json({ error: 'rate_limited' });
    if (!deviceStore) return res.status(500).json({ error: 'device_store_not_configured' });
    const { code, deviceName, totpCode, deviceType, platform } = req.body || {};
    if (!code || !deviceName) return res.status(400).json({ error: 'missing' });
    // Issue #48: checked before consuming the pairing code -- a wrong TOTP
    // attempt should not burn the single-use pairing code the admin issued.
    if (mobileTotpSecret) {
      if (!totpCode) return res.status(400).json({ error: 'totp_code_required' });
      if (!verifyTotpCode(mobileTotpSecret, totpCode)) {
        return res.status(401).json({ error: 'invalid_totp_code' });
      }
    }
    const ok = deviceStore.consumePairingCode(String(code));
    if (!ok) return res.status(400).json({ error: 'invalid_or_expired_code' });
    const token = randomToken();
    const dev = deviceStore.addDevice({
      name: deviceName,
      token,
      allowMemorySync: false,
      deviceType: typeof deviceType === 'string' ? deviceType : 'mobile',
      platform: typeof platform === 'string' ? platform : null,
    });
    res.json({
      token,
      device: {
        id: dev.id,
        name: dev.name,
        deviceType: dev.deviceType,
        platform: dev.platform,
        createdAt: dev.createdAt,
      },
    });
  });

  // Admin: list devices
  router.get('/devices', (req, res) => {
    const auth = adminAuthMiddleware(req, res);
    if (!auth.ok) return res.status(auth.status).json(auth.body);
    if (!deviceStore) return res.status(500).json({ error: 'device_store_not_configured' });
    const list = deviceStore.listDevices();
    res.json({ devices: list });
  });

  // Admin revoke
  router.post('/devices/:id/revoke', (req, res) => {
    const auth = adminAuthMiddleware(req, res);
    if (!auth.ok) return res.status(auth.status).json(auth.body);
    if (!deviceStore) return res.status(500).json({ error: 'device_store_not_configured' });
    const id = req.params.id;
    const ok = deviceStore.revokeDevice(id);
    if (!ok) return res.status(404).json({ error: 'not_found' });
    disconnectDeviceConnections(id);
    res.json({ ok: true });
  });

  // Admin rotate token
  router.post('/devices/:id/rotate', (req, res) => {
    const auth = adminAuthMiddleware(req, res);
    if (!auth.ok) return res.status(auth.status).json(auth.body);
    if (!deviceStore) return res.status(500).json({ error: 'device_store_not_configured' });
    const id = req.params.id;
    const newToken = randomToken();
    const ok = deviceStore.rotateToken(id, newToken);
    if (!ok) return res.status(404).json({ error: 'not_found' });
    disconnectDeviceConnections(id);
    res.json({ token: newToken });
  });

  // token-protected simple ping (supports Bearer or x-device-token)
  router.get('/ping', (req, res) => {
    const token = presentedDeviceToken(req);
    if (!token) return res.status(401).json({ error: 'missing_token' });
    if (!deviceStore) return res.status(401).json({ error: 'invalid_token' });
    const dev = deviceStore.findDeviceByToken(token);
    if (!dev) return res.status(401).json({ error: 'invalid_token' });
    deviceStore.updateLastSeen(dev.id);
    res.json({
      ok: true,
      device: { id: dev.id, name: dev.name, deviceType: dev.deviceType, platform: dev.platform },
    });
  });

  // existing mobile routes for auth, chat, synth, summaries
  router.post("/auth/unlock", (req, res) => {
    const clientKey = mobileUnlockRateLimiter.keyFor(req);
    if (mobileUnlockRateLimiter.isLimited(clientKey)) {
      return res.status(429).json({
        ok: false,
        error: "Too many unlock attempts. Try again later.",
      });
    }

    let passcode;
    try {
      passcode = requireString(req.body?.passcode, "passcode");
    } catch (error) {
      if (error instanceof ValidationError) {
        return sendValidationError(res, error);
      }
      throw error;
    }
    const unlocked = mobileAuth.unlock(passcode);
    if (!unlocked.ok) {
      if (mobileUnlockRateLimiter.recordFailure(clientKey)) {
        return res.status(429).json({
          ok: false,
          error: "Too many unlock attempts. Try again later.",
        });
      }
      return res.status(401).json({ ok: false, error: unlocked.error });
    }
    mobileUnlockRateLimiter.clear(clientKey);

    return res.json({
      ok: true,
      token: unlocked.token,
      expiresAt: unlocked.expiresAt,
    });
  });

  router.post("/chat/text", requireMobileOrDeviceAuth, async (req, res) => {
    try {
      const text = requireString(req.body?.text, "text");

      const sessionId = optionalString(req.body?.sessionId, "sessionId", null);
      const assistantMode = optionalString(
        req.body?.assistantMode,
        "assistantMode",
        null,
      );
      const reply = await buildAssistantReply(
        text,
        "",
        "",
        "default",
        sessionId,
        assistantMode,
      );
      return res.json({ text, reply });
    } catch (error) {
      if (error instanceof ValidationError) {
        return sendValidationError(res, error);
      }
      console.error(error);
      return res.status(500).json({ error: String(error) });
    }
  });

  router.post(
    "/chat/audio",
    requireMobileOrDeviceAuth,
    upload.single("file"),
    async (req, res) => {
      let uploadPaths = null;
      try {
        requireFile(req.file, "file");

        uploadPaths = { tmpPath: req.file.path, audioPath: req.file.path };
        uploadPaths = normalizeUploadedAudio(req.file);
        const transcript = await runWhisper(uploadPaths.audioPath);
        const sessionId = optionalString(
          req.body?.sessionId,
          "sessionId",
          null,
        );
        const assistantMode = optionalString(
          req.body?.assistantMode,
          "assistantMode",
          null,
        );
        const reply = await buildAssistantReply(
          transcript,
          "",
          "",
          "default",
          sessionId,
          assistantMode,
        );
        return res.json({ transcript, reply });
      } catch (error) {
        if (error instanceof ValidationError) {
          return sendValidationError(res, error);
        }
        console.error(error);
        return res.status(500).json({ error: String(error) });
      } finally {
        if (uploadPaths) {
          cleanupUploadedAudio(uploadPaths.tmpPath, uploadPaths.audioPath);
        }
      }
    },
  );

  router.post("/synthesize", requireMobileOrDeviceAuth, async (req, res) => {
    try {
      const text = requireString(req.body?.text, "text");

      // Part of #909: the phone sends the sentence's emotion tag too, same as
      // the desktop /synthesize; unknown values are ignored.
      const emotion = EMOTION_TAGS.includes(req.body?.emotion) ? req.body.emotion : undefined;

      const audio = await synthesizeReply(text, { emotion });
      res.setHeader("Content-Type", "audio/wav");
      return res.send(audio);
    } catch (error) {
      if (error instanceof ValidationError) {
        return sendValidationError(res, error);
      }
      console.error(error);
      return res.status(500).json({ error: String(error) });
    }
  });

  router.post("/summaries", requireMobileOrDeviceAuth, (req, res) => {
    try {
      const summary = mobileMemoryStore.saveSummary({
        id: optionalString(req.body?.id, "id", ""),
        source: optionalString(req.body?.source, "source", "phone") || "phone",
        direction: "phone-to-pc",
        chatId: optionalString(req.body?.chatId, "chatId", ""),
        title: optionalString(req.body?.title, "title", ""),
        summary: requireString(req.body?.summary, "summary"),
      });
      return res.json({ summary });
    } catch (error) {
      if (error instanceof ValidationError) {
        return sendValidationError(res, error);
      }
      return res.status(400).json({ error: error.message });
    }
  });

  router.get("/summaries", requireMobileOrDeviceAuth, (req, res) => {
    try {
      const direction = cleanText(req.query?.direction);
      const filter = direction ? { direction } : {};
      return res.json({ summaries: mobileMemoryStore.listSummaries(filter) });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  app.use(
    "/mobile/app",
    express.static(path.join(__dirname, "mobile-app"), {
      extensions: ["html"],
      index: "index.html",
    }),
  );

  app.use("/mobile", router);

  // Satellite routes (#707): active-voice ownership ("one voice at a time") and status.
  const satelliteRouter = express.Router();
  satelliteRouter.use(satelliteLimiter);

  satelliteRouter.get("/active-voice", (req, res) => {
    return res.json({ ok: true, active: activeVoiceDevice.getActive() });
  });

  satelliteRouter.post("/active-voice", express.json(), (req, res) => {
    try {
      const paired = req.pairedDevice || null;
      const deviceId = paired
        ? paired.id
        : optionalString(req.body?.deviceId, "deviceId", "desktop") || "desktop";
      const deviceName = paired
        ? paired.name
        : optionalString(req.body?.deviceName, "deviceName", "Desktop") || "Desktop";
      const deviceType = paired
        ? paired.deviceType || "satellite"
        : optionalString(req.body?.deviceType, "deviceType", "desktop") || "desktop";
      const source = optionalString(req.body?.source, "source", "voice") || "voice";
      const result = activeVoiceDevice.claim({ deviceId, deviceName, deviceType, source });
      return res.json({ ok: true, ...result });
    } catch (error) {
      if (error instanceof ValidationError) {
        return sendValidationError(res, error);
      }
      return res.status(400).json({ ok: false, error: error.message });
    }
  });

  function handleReleaseActiveVoice(req, res) {
    try {
      const paired = req.pairedDevice || null;
      const requestedId = paired
        ? paired.id
        : optionalString(req.body?.deviceId, "deviceId", null);
      const result = activeVoiceDevice.release(requestedId);
      return res.json({ ok: true, ...result });
    } catch (error) {
      if (error instanceof ValidationError) {
        return sendValidationError(res, error);
      }
      return res.status(400).json({ ok: false, error: error.message });
    }
  }

  satelliteRouter.delete("/active-voice", express.json(), handleReleaseActiveVoice);
  satelliteRouter.post("/active-voice/release", express.json(), handleReleaseActiveVoice);

  satelliteRouter.get("/status", (req, res) => {
    return res.json({
      ok: true,
      device: req.pairedDevice
        ? {
            id: req.pairedDevice.id,
            name: req.pairedDevice.name,
            deviceType: req.pairedDevice.deviceType || "satellite",
            platform: req.pairedDevice.platform || null,
          }
        : null,
      activeVoice: activeVoiceDevice.getActive(),
    });
  });

  app.use("/satellite", satelliteRouter);
}

module.exports = {
  createDefaultMobileAuth,
  createUnlockRateLimiter,
  registerMobileRoutes,
};
