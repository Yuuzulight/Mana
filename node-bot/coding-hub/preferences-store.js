const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_PREFERENCES_FILE = path.join(
  __dirname,
  "..",
  "data",
  "coding-hub-preferences.json",
);

function assertSafeProjectPath(projectPath) {
  const raw = typeof projectPath === "string" ? projectPath.trim() : "";
  if (!raw || raw.includes("\0") || raw.length > 1024) {
    throw new Error("projectPath must be a valid non-empty path");
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw)) {
    throw new Error("projectPath must not contain '..' traversal segments");
  }
  return raw;
}

function normalizeProjectPath(projectPath, platform = process.platform) {
  const raw = assertSafeProjectPath(projectPath);
  let resolved = path.resolve(raw);
  const root = path.parse(resolved).root;
  while (resolved.length > root.length && (resolved.endsWith("\\") || resolved.endsWith("/"))) {
    resolved = resolved.slice(0, -1);
  }
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function displayProjectPath(projectPath) {
  const raw = assertSafeProjectPath(projectPath);
  let resolved = path.resolve(raw);
  const root = path.parse(resolved).root;
  while (resolved.length > root.length && (resolved.endsWith("\\") || resolved.endsWith("/"))) {
    resolved = resolved.slice(0, -1);
  }
  return resolved;
}

function readJsonFile(filePath) {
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

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw error;
  }
}

function createPreferencesStore(options = {}) {
  const filePath = options.filePath || DEFAULT_PREFERENCES_FILE;
  const now = options.now || (() => new Date());
  const platform = options.platform || process.platform;
  let records = readJsonFile(filePath);

  function reload() {
    records = readJsonFile(filePath);
    return list();
  }

  function get(projectPath) {
    const key = normalizeProjectPath(projectPath, platform);
    const entry = records[key];
    return entry ? { ...entry } : null;
  }

  function set(projectPath, preferredAgent) {
    const key = normalizeProjectPath(projectPath, platform);
    if (preferredAgent === null || preferredAgent === undefined || preferredAgent === "") {
      delete records[key];
      writeJsonAtomic(filePath, records);
      return null;
    }
    const cleanAgent = String(preferredAgent).trim().toLowerCase();
    if (!/^[a-z0-9_-]{1,40}$/.test(cleanAgent)) {
      throw new Error("preferredAgent must be a valid agent id");
    }
    const entry = {
      projectPath: displayProjectPath(projectPath),
      preferredAgent: cleanAgent,
      updatedAt: now().toISOString(),
    };
    records[key] = entry;
    writeJsonAtomic(filePath, records);
    return { ...entry };
  }

  function remove(projectPath) {
    const key = normalizeProjectPath(projectPath, platform);
    if (!Object.prototype.hasOwnProperty.call(records, key)) {
      return false;
    }
    delete records[key];
    writeJsonAtomic(filePath, records);
    return true;
  }

  function list() {
    return Object.values(records).map((entry) => ({ ...entry }));
  }

  return {
    filePath,
    get,
    set,
    remove,
    list,
    reload,
  };
}

module.exports = {
  DEFAULT_PREFERENCES_FILE,
  assertSafeProjectPath,
  normalizeProjectPath,
  createPreferencesStore,
};
