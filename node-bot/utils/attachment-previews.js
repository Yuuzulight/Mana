const { randomBytes } = require("node:crypto");
const { isLocalRestartRequest, presentsAdminKey } = require("../admin-key");

const MAX_BYTES = 32 * 1024 * 1024;
const MAX_ENTRIES = 12;
const TTL_MS = 10 * 60 * 1000;

function createAttachmentPreviews({
  maxBytes = MAX_BYTES, maxEntries = MAX_ENTRIES, ttlMs = TTL_MS, now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  const entries = new Map();
  let total = 0;

  function remove(id) {
    const entry = entries.get(id);
    if (!entry) return;
    clearTimer(entry.timer);
    total -= entry.buffer.length;
    entries.delete(id);
  }

  function register(sessionId, kind, buffer) {
    if (!sessionId || kind !== "audio" ||
        !Buffer.isBuffer(buffer) || !buffer.length || buffer.length > maxBytes || maxEntries < 1) return null;
    while (entries.size >= maxEntries || total + buffer.length > maxBytes) {
      remove(entries.keys().next().value);
    }
    const id = randomBytes(16).toString("hex");
    const timer = setTimer(() => remove(id), ttlMs);
    timer.unref?.();
    entries.set(id, { sessionId, buffer, timer, expiresAt: now() + ttlMs });
    total += buffer.length;
    return id;
  }

  function read(sessionId, id) {
    const entry = entries.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      remove(id);
      return null;
    }
    if (entry.sessionId !== sessionId) return null;
    return entry.buffer;
  }

  return { register, read };
}

function registerAttachmentPreviewRoute(context, previews) {
  context.app.get("/documents/citation-preview/:id", (req, res) => {
    res.set({
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    if (!isLocalRestartRequest(req) || !presentsAdminKey(req, context.env)) {
      return res.status(403).json({ error: "Attachment previews are only available from this PC." });
    }
    const sessionId = req.query.sessionId;
    const id = req.params.id;
    const preview = typeof sessionId === "string" && sessionId.length <= 256 &&
      /^[a-f0-9]{32}$/.test(id) ? previews.read(sessionId, id) : null;
    if (!preview) return res.status(404).json({ error: "The original attachment preview has expired." });
    res.set({
      "Content-Type": "audio/wav",
      "Content-Length": String(preview.length),
      "Content-Security-Policy": "sandbox; default-src 'none'",
    });
    return res.end(preview);
  });
}

module.exports = { createAttachmentPreviews, registerAttachmentPreviewRoute };
