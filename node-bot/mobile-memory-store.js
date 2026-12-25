const fs = require("fs");
const path = require("path");

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function readJsonArray(filePath) {
  if (!fs.existsSync(filePath)) {
    return [];
  }

  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) {
    return [];
  }

  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("mobile summaries store must contain a JSON array");
  }
  return parsed;
}

function writeJsonArray(filePath, items) {
  const tempPath = `${filePath}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(items, null, 2)}\n`, "utf8");
  fs.renameSync(tempPath, filePath);
}

function cleanText(value, maxLength) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function normalizeSummary(input, createdAt) {
  const id = cleanText(input.id, 120);
  const summary = cleanText(input.summary, 4000);
  if (!id) {
    throw new Error("summary id is required");
  }
  if (!summary) {
    throw new Error("summary text is required");
  }

  const direction =
    input.direction === "pc-to-phone" ? "pc-to-phone" : "phone-to-pc";

  return {
    id,
    source: cleanText(input.source || "phone", 40),
    direction,
    chatId: cleanText(input.chatId, 120),
    title: cleanText(input.title, 160),
    summary,
    createdAt,
  };
}

function createMobileMemoryStore(options = {}) {
  const dataDir =
    options.dataDir || process.env.MOBILE_MEMORY_DIR || path.join(__dirname, "data");
  const now = options.now || (() => new Date().toISOString());
  const filePath = path.join(dataDir, "mobile-summaries.json");

  if (options.primary) {
    const primary = options.primary;
    function key(id) {
      const normalized = cleanText(id, 120);
      if (!normalized) throw new Error("summary id is required");
      return "mobile/" + normalized;
    }
    function save(input, replace) {
      const record = normalizeSummary(input, now());
      const id = key(record.id);
      const existing = primary.get(id);
      if (!replace && existing) return existing;
      primary.put(id, record);
      return record;
    }
    return {
      backend: "elysia", configured: true,
      async saveSummary(input) { return save(input, false); },
      async putSummary(input) { return save(input, true); },
      async getSummary(id) { return primary.get(key(id)); },
      async deleteSummary(id) { primary.put(key(id), null); },
      async listSummaries({ prefix = "", direction } = {}) {
        return primary.list("mobile/" + prefix).map(id => primary.get(id))
          .filter(item => !direction || item.direction === direction)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
      },
      sync: primary.sync, serveOnce: primary.serveOnce, close: primary.close,
    };
  }

  if (options.elysia !== undefined) {
    const records = require("./elysia-summaries").summaryRecords(options.elysia);
    function key(value) {
      const id = cleanText(value, 120);
      if (!id) throw new Error("summary id is required");
      return id;
    }
    return {
      backend: "elysia",
      configured: Boolean(options.elysia),
      async saveSummary(input) { return records.put(normalizeSummary(input, now()), false); },
      async putSummary(input) { return records.put(normalizeSummary(input, now()), true); },
      async getSummary(id) { return records.get(key(id)); },
      async deleteSummary(id) { return records.delete(key(id)); },
      async listSummaries({ prefix = "", direction } = {}) {
        const summaries = await records.list(prefix);
        return direction ? summaries.filter(item => item.direction === direction) : summaries;
      },
      serveOnce: records.serveOnce,
      sync: records.sync,
      close: records.close,
    };
  }

  ensureDir(dataDir);

  function listSummaries(filter = {}) {
    const summaries = readJsonArray(filePath);
    return summaries.filter(item => (!filter.direction || item.direction === filter.direction) &&
      (!filter.prefix || item.id.startsWith(filter.prefix)));
  }

  function saveSummary(input) {
    const summaries = readJsonArray(filePath);
    const summary = normalizeSummary(input, now());
    const existing = summaries.find(
      (item) => cleanText(item.id, 120) === summary.id,
    );
    if (existing) {
      return existing;
    }

    summaries.push(summary);
    writeJsonArray(filePath, summaries);
    return summary;
  }

  return {
    filePath,
    listSummaries,
    saveSummary,
  };
}

function configuredMobileMemoryStore(env = process.env, primary) {
  if (primary === undefined) primary = require("./elysia-primary").configuredPrimary(env);
  if (primary) return createMobileMemoryStore({ primary });
  if (env.MANA_ELYSIA_SUMMARIES !== "1") return createMobileMemoryStore({ dataDir: env.MOBILE_MEMORY_DIR });
  const { configuredElysia } = require("./elysia-memory");
  const root = env.MANA_ELYSIA_DIR;
  const elysia = configuredElysia({
    ...env,
    MANA_ELYSIA_ENABLED: "1",
    MANA_ELYSIA_DIR: root && path.join(root, "summaries-v1"),
  }, "summaries");
  return createMobileMemoryStore({ elysia });
}

module.exports = {
  configuredMobileMemoryStore,
  createMobileMemoryStore,
};
