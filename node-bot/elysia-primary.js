"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { HEAD, publication, decodeBody, decode, pointer } = require("./elysia-summaries");
const { openElysia } = require("./elysia-memory");

const LIMIT = 1500000;
const documents = ["facts.json", "entity-types.json", "entity-index.json", "emotional-state.json"];
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
function check(ok) {
  if (!ok) throw new Error("Invalid Elysia primary migration or backup");
}

function atomic(file, value) {
  fs.writeFileSync(file + ".tmp", JSON.stringify(value), { flush: true, mode: 0o600 });
  fs.renameSync(file + ".tmp", file);
}

function sqlite(file, fn) {
  const Database = require("better-sqlite3");
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    check(db.pragma("integrity_check", { simple: true }) === "ok");
    return fn(db);
  } finally { db.close(); }
}

// Freeze one import set before touching the peer. SQLite serialization includes
// committed WAL pages, unlike copying a potentially stale main database file.
function backup(root, dataDir, mobileDir, bridge, previous, prior) {
  const dir = fs.mkdtempSync(path.join(root, "backup-" + new Date().toISOString().replace(/:/g, "-") + "-"));
  const files = {};
  function copy(name, base = dataDir) {
    const source = path.join(base, name);
    if (!present(source)) return;
    const dest = path.join(dir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const bytes = name.endsWith(".db") ? sqlite(source, db => db.serialize()) : fs.readFileSync(source);
    fs.writeFileSync(dest, bytes, { flag: "wx", flush: true, mode: 0o600 });
    files[name] = hash(bytes);
  }
  for (const name of [...documents, "memory-graph.db", "session-search.db"]) copy(name);
  const sessions = path.join(dataDir, "sessions");
  if (present(sessions)) {
    for (const file of fs.readdirSync(sessions).sort()) {
      if (file.endsWith(".json")) copy("sessions/" + file);
    }
  }
  copy("mobile-summaries.json", mobileDir);
  let bridgeLegacyIds;
  if (bridge) {
    // The old bridge supersedes JSON that existed before the first
    // snapshot. A local restart may have appended new IDs in the gap.
    if (previous) {
      bridgeLegacyIds = prior.bridgeLegacyIds;
      if (!bridgeLegacyIds) {
        const name = "mobile-summaries.json";
        const file = path.join(root, previous.directory, name);
        if (prior.files[name]) check(hash(fs.readFileSync(file)) === prior.files[name]);
        bridgeLegacyIds = prior.files[name] ? json(file).map(item => item.id) : [];
      }
    }
    const bytes = Buffer.from(JSON.stringify(bridge));
    fs.writeFileSync(path.join(dir, "summaries-v1.json"), bytes, { flag: "wx", flush: true, mode: 0o600 });
    files["summaries-v1.json"] = hash(bytes);
  }
  const manifest = path.join(dir, "manifest.json");
  atomic(manifest, { dataDir, mobileDir, files, bridgeLegacyIds });
  return { version: 1, directory: path.basename(dir), digest: hash(fs.readFileSync(manifest)) };
}

function readManifest(root, state, dataDir, mobileDir) {
  check(state.version === 1 && /^backup-[\w.-]+$/.test(state.directory));
  const dir = path.join(root, state.directory);
  const manifest = path.join(dir, "manifest.json");
  check(hash(fs.readFileSync(manifest)) === state.digest);
  const source = json(manifest);
  check(source.dataDir === dataDir && source.mobileDir === mobileDir);
  return source;
}

function verifyBackup(root, state, dataDir, mobileDir) {
  const source = readManifest(root, state, dataDir, mobileDir);
  const dir = path.join(root, state.directory);
  const stale = source.bridgeLegacyIds && new Set(source.bridgeLegacyIds);
  const records = new Map();
  for (const [name, digest] of Object.entries(source.files)) {
    const file = path.join(dir, name);
    check(hash(fs.readFileSync(file)) === digest);
    if (name.endsWith(".db")) {
      sqlite(file, db => {
        if (name === "memory-graph.db") {
          const edges = db.prepare("SELECT * FROM memory_graph_edges").all();
          const history = db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_graph_edge_history'").get()
            ? db.prepare("SELECT * FROM memory_graph_edge_history ORDER BY rowid").all() : [];
          records.set("graph", { edges, history });
        }
      });
    } else if (name === "summaries-v1.json") {
      // This peer was authoritative. A missing legacy ID may have been
      // deleted there. Never revive it from an older JSON snapshot.
      for (const item of json(file)) {
        const key = "mobile/" + item.id;
        if (records.get(key) && JSON.stringify(records.get(key)) !== JSON.stringify(item)) {
          throw new Error("Conflicting mobile summary written during migration");
        }
        records.set(key, item);
      }
    } else if (name === "mobile-summaries.json") {
      const items = json(file);
      check(Array.isArray(items));
      for (const item of items) {
        check(typeof item.id === "string" && item.id.length > 0);
        if (!records.has("mobile/" + item.id)) records.set("mobile/" + item.id,
          source.files["summaries-v1.json"] && (!stale || stale.has(item.id)) ? null : item);
      }
    } else {
      const value = json(file);
      check(value && typeof value === "object" && !Array.isArray(value));
      if (name === "facts.json") check(Array.isArray(value.facts));
      if (name.startsWith("sessions/")) {
        check(typeof value.sessionId === "string" &&
          name === "sessions/" + Buffer.from(value.sessionId).toString("base64url") + ".json");
      }
      records.set(name, value);
    }
  }
  return records;
}

function sourceGuards(dataDir, mobileDir) {
  return [...new Set([dataDir, mobileDir])].map(dir => path.join(dir, ".elysia-primary-v1.json"));
}

function openPrimary({ root, dataDir, mobileDir, peer, readBridge, device }) {
  fs.mkdirSync(root, { recursive: true });
  const marker = path.join(root, "migration-v1.json");
  let rows, records, busy = false, failed = false;
  const views = [];
  function refresh() {
    rows = new Map(peer.scanSync());
    records = new Map();
    for (const [key, token] of rows) {
      if (key < HEAD) continue;
      const record = decodeBody(rows, key, token, LIMIT);
      check(record.version === 1 && Object.hasOwn(record, "value"));
      records.set(record.id, record.value);
    }
  }
  function ready() {
    if (failed || busy) throw new Error("Elysia primary unavailable");
  }
  function put(id, value) {
    ready();
    const record = JSON.parse(JSON.stringify({ version: 1, id, value }));
    check(!rows.has(pointer(id)) || records.has(id));
    if (records.has(id) && JSON.stringify(records.get(id)) === JSON.stringify(record.value)) return;
    check(Object.hasOwn(record, "value"));
    try {
      for (const [key, word] of publication(rows, record, LIMIT)) {
        peer.putSync(key, word);
        rows.set(key, word);
      }
      records.set(id, record.value);
    } catch (error) {
      failed = true; // publication outcome uncertain until reopened
      throw error;
    }
  }
  refresh();
  let state = present(marker) ? json(marker) : null;
  if (state) {
    check(state.version === 1 && typeof state.complete === "boolean");
    check(state.dataDir === dataDir && state.mobileDir === mobileDir);
  }

  const guards = sourceGuards(dataDir, mobileDir);
  function matches(file) {
    if (!present(file)) return false;
    const guard = json(file);
    if (!state || guard.root !== root || guard.device !== device) {
      throw new Error("Elysia primary binding mismatch");
    }
    return guard.digest === state.digest;
  }
  // A marker can survive a crash before either source was fenced. A
  // replacement marker can also coexist with the previous guard digest.
  // Never mix a fresh snapshot with already published or staged words.
  const bound = guards.map(matches).every(Boolean);
  if (!bound && (state?.complete || rows.size)) throw new Error("Elysia primary binding mismatch");
  // A pending import must retain its original summary authority, including
  // an empty bridge whose absent IDs encode deletions. Check before changing
  // the marker, writing guards or continuing a partially staged publication.
  const prior = state && !state.complete ? readManifest(root, state, dataDir, mobileDir) : null;
  let bridge;
  if (prior?.files["summaries-v1.json"]) {
    try {
      bridge = readBridge?.();
      if (!Array.isArray(bridge)) throw new Error("Missing summaries-v1 source");
    } catch (cause) {
      throw new Error("Authoritative summary bridge unavailable. Restore MANA_ELYSIA_SUMMARIES=1 and the original summaries-v1 directory.", { cause });
    }
  } else if (!bound) {
    bridge = readBridge?.();
  }
  if (!bound) {
    state = { ...backup(root, dataDir, mobileDir, bridge, state, prior), dataDir, mobileDir, complete: false };
    atomic(marker, state);
    for (const file of guards) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      atomic(file, { root, device, digest: state.digest });
    }
    check(guards.every(matches));
  }
  const sentinel = "migration/" + state.digest;
  if (!state.complete) {
    const input = verifyBackup(root, state, dataDir, mobileDir);
    // Detect an impossible import before spending one process per word.
    const planned = new Map(rows);
    for (const [id, value] of [...input, [sentinel, true]]) {
      if (records.has(id)) {
        check(JSON.stringify(records.get(id)) === JSON.stringify(value));
        continue;
      }
      check(!planned.has(pointer(id)));
      for (const [key, word] of publication(planned, { version: 1, id, value }, LIMIT)) {
        planned.set(key, word);
        check(planned.size <= 204600);
      }
    }
    for (const [id, value] of input) {
      if (!records.has(id)) put(id, value);
    }
    if (!records.has(sentinel)) put(sentinel, true);
    refresh();
    for (const [id, value] of input) {
      check(JSON.stringify(records.get(id)) === JSON.stringify(value));
    }
    check(records.get(sentinel) === true);
    atomic(marker, { ...state, complete: true, count: input.size, completedAt: new Date().toISOString() });
  }
  check(records.get(sentinel) === true);

  async function exchange(method, args) {
    ready();
    busy = true;
    try {
      return await peer[method](...args);
    } finally {
      busy = false;
      try {
        refresh();
        check(records.get(sentinel) === true);
        for (const rebuild of views) rebuild();
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }
  return {
    put,
    get(id) { ready(); return structuredClone(records.get(id) ?? null); },
    list(prefix) {
      ready();
      return [...records.keys()].filter(id => id.startsWith(prefix) && records.get(id) !== null);
    },
    attach(rebuild) { rebuild(); views.push(rebuild); },
    sync: (...args) => exchange("sync", args),
    serveOnce: (...args) => exchange("serveOnce", args),
    close: () => peer.close(),
  };
}

// Treat access errors as fatal. An unreadable guard is not an absent guard.
function present(file) {
  try { fs.statSync(file); return true; }
  catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function configuredPrimary(env = process.env) {
  const dataDir = path.resolve(env.MANA_ACP_MEMORY_DIR || path.join(__dirname, "data", "acp-memory"));
  const mobileDir = path.resolve(env.MOBILE_MEMORY_DIR || path.join(__dirname, "data"));
  const root = env.MANA_ELYSIA_DIR && path.isAbsolute(env.MANA_ELYSIA_DIR)
    ? path.join(env.MANA_ELYSIA_DIR, "primary-v1") : null;
  const existing = sourceGuards(dataDir, mobileDir).filter(present);
  const marked = root && present(path.join(root, "migration-v1.json"));
  const device = env.MANA_ELYSIA_DEVICE;
  const binary = env.MANA_ELYSIA_BINARY;
  const enabled = env.MANA_ELYSIA_PRIMARY === "1" || (env.MANA_ELYSIA_PRIMARY !== "0" &&
    (env.MANA_ELYSIA_ENABLED === "1" || env.MANA_ELYSIA_SUMMARIES === "1"));
  if (existing.length || marked) {
    if (!enabled || !marked) throw new Error("Restore the migrated Elysia primary configuration before startup");
    for (const file of existing) {
      const guard = json(file);
      if (guard.root !== root || guard.device !== device) {
        throw new Error("Elysia primary binding mismatch");
      }
    }
  }
  if (!enabled) return null;
  if (!root || !binary || !path.isAbsolute(binary) || !device || !present(binary)) {
    if (marked || env.MANA_ELYSIA_PRIMARY === "1") throw new Error("Elysia primary unavailable");
    return null;
  }
  const peer = openElysia({ ffi: env.MANA_ELYSIA_FFI, binary, directory: path.join(root, "peer"), device,
    key: env.MANA_ELYSIA_KEY, store: "primary-v1" });
  return openPrimary({
    root, peer, dataDir, mobileDir, device,
    readBridge() {
      const directory = path.join(env.MANA_ELYSIA_DIR, "summaries-v1");
      if (env.MANA_ELYSIA_SUMMARIES !== "1" || !present(directory) ||
          !fs.readdirSync(directory).length) return null;
      const bridge = openElysia({ ffi: env.MANA_ELYSIA_FFI, binary, directory, device, store: "summaries" });
      const rows = new Map(bridge.scanSync());
      return [...rows].filter(([key]) => key >= HEAD).map(([key, token]) => decode(rows, key, token));
    },
  });
}

module.exports = { configuredPrimary, openPrimary, verifyBackup };
