"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { openPrimary, configuredPrimary, verifyBackup } = require("../elysia-primary");
const { createMobileMemoryStore, configuredMobileMemoryStore } = require("../mobile-memory-store");
const { createMemoryGraph } = require("../memory-graph");
const { createAcpMemoryStore } = require("../acp-memory-store");
const { createSessionSearchIndex } = require("../session-search-index");

const at = "2025-01-01T00:00:00.000Z";
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "primary-test-"));
  const cleanup = [];
  t.after(() => {
    for (const close of cleanup) close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const root = path.join(dir, "primary-v1");
  const dataDir = path.join(dir, "legacy");
  const mobileDir = path.join(dir, "mobile");
  fs.mkdirSync(path.join(dataDir, "sessions"), { recursive: true });
  const rows = new Map();
  const peer = {
    writes: 0,
    scanSync: () => rows,
    putSync(k, v) { this.writes++; rows.set(k, v); },
    close() {},
  };
  const options = { root, dataDir, mobileDir, peer, device: "1" };
  return {
    ...options, dir, rows, cleanup,
    open: () => openPrimary(options),
    state: () => JSON.parse(fs.readFileSync(path.join(root, "migration-v1.json"))),
    env: device => ({
      MANA_ACP_MEMORY_DIR: dataDir, MOBILE_MEMORY_DIR: mobileDir,
      MANA_ELYSIA_ENABLED: "1", MANA_ELYSIA_DEVICE: device, MANA_ELYSIA_DIR: dir,
      MANA_ELYSIA_BINARY: process.env.MANA_TEST_ELYSIA, MANA_ELYSIA_KEY: "ac".repeat(32),
    }),
  };
}

function populate(t, f) {
  const session = { sessionId: "s", createdAt: at, updatedAt: at, summary: "historic",
    turns: [{ user: "sunflower", assistant: "yellow", at }] };
  fs.writeFileSync(path.join(f.dataDir, "sessions", "cw.json"), JSON.stringify(session));
  const facts = [{ key: "archived", value: "green", invalidatedAt: at }];
  fs.writeFileSync(path.join(f.dataDir, "facts.json"), JSON.stringify({ facts }));
  const legacy = createMobileMemoryStore({ dataDir: f.mobileDir, now: () => at });
  const item = legacy.saveSummary({ id: "trip/1", summary: "original" });
  const graph = createMemoryGraph({ dbPath: path.join(f.dataDir, "memory-graph.db"), now: () => at });
  graph.reinforce(["a", "b"]);
  graph.reinforce(["a", "b"]);
  const search = createSessionSearchIndex({ dbPath: path.join(f.dataDir, "session-search.db") });
  search.indexTurn({ sessionId: "ghost", turn: { user: "obsolete", at } });
  f.cleanup.push(() => { graph.close(); search.close(); });
  return { session, facts, item, legacy };
}

function views(t, f, primary) {
  const memoryGraph = createMemoryGraph({ primary, now: () => at });
  const sessionSearchIndex = createSessionSearchIndex({ dbPath: ":memory:" });
  const acp = createAcpMemoryStore({ primary, dataDir: f.dataDir, memoryGraph, sessionSearchIndex });
  const mobile = createMobileMemoryStore({ primary, now: () => at });
  t.after(() => { memoryGraph.close(); sessionSearchIndex.close(); });
  return { acp, mobile, graph: memoryGraph, search: sessionSearchIndex };
}

test("populated migration, verified WAL backup, restart and canonical updates", async t => {
  const f = fixture(t);
  assert.equal(configuredPrimary({ MANA_ACP_MEMORY_DIR: f.dataDir, MOBILE_MEMORY_DIR: f.mobileDir }), null);
  const { session, facts, item, legacy } = populate(t, f);
  const store = f.open();
  const state = f.state();
  assert.equal(state.complete, true);
  assert.equal(state.version, 1);
  assert.match(state.directory, /^backup-\d{4}-\d\d-\d\dT/);
  const frozen = verifyBackup(f.root, state, f.dataDir, f.mobileDir);
  assert.equal(frozen.get("graph").edges[0].weight, 2);
  assert.deepEqual(store.get("facts.json").facts, facts);
  const { acp, mobile, graph, search } = views(t, f, store);
  assert.equal(acp.getSession("s").summary, session.summary);
  assert.deepEqual(acp.listFacts(), facts);
  acp.rememberFact({ key: "fruit", text: "Bananas" });
  assert.ok(acp.listFacts().some(fact => fact.key === "fruit"));
  assert.deepEqual(acp.listSessions().map(s => s.sessionId), ["s"]);
  assert.deepEqual(search.listSessionIds(), ["s"]);
  assert.ok(search.sessionIdsMatching("sunflower").has("s"));
  assert.equal(graph.getNeighbors("a")[0].weight, 2);
  assert.deepEqual([...graph.activity().values()], [BigInt(Date.parse(at)), BigInt(Date.parse(at))]);
  assert.deepEqual(await mobile.saveSummary({ id: item.id, summary: "ignored" }), item);
  await mobile.putSummary({ id: item.id, summary: "updated" });
  graph.reinforce(["a", "b"]);
  await acp.appendTurn({ sessionId: "s", user: "magnolia", assistant: "tree" });
  assert.ok(search.sessionIdsMatching("magnolia").has("s"));
  assert.equal(acp.deleteSession("s"), true);
  assert.deepEqual(search.listSessionIds(), []);
  await mobile.deleteSummary(item.id);
  assert.deepEqual(legacy.listSummaries(), [item]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.dataDir, "sessions", "cw.json"))), session);
  const writes = f.peer.writes;
  const again = views(t, f, f.open());
  assert.equal(f.peer.writes, writes);
  assert.deepEqual(f.state(), state);
  assert.equal(again.acp.getSession("s"), null);
  assert.ok(again.acp.listFacts().some(fact => fact.key === "fruit"));
  assert.deepEqual(await again.mobile.listSummaries(), []);
  assert.equal(again.graph.getNeighbors("a")[0].weight, 3);
  f.rows.clear();
  assert.throws(f.open, /Invalid/);
});

test("background summaries and privacy operations ignore stale legacy files", async t => {
  const f = fixture(t);
  populate(t, f);
  const primary = f.open();
  const { acp } = views(t, f, primary);
  const { loadSessionSummaries } = require("../dream-mode");
  const { wipeData, gatherExportEntries } = require("../capabilities/privacy-data-capability");
  const context = { localAppData: f.dir, acpMemoryStore: acp, voiceDataDir: path.join(f.dir, "voice") };
  const load = () => loadSessionSummaries({ primary, maxFiles: 5, meta: {}, sessionsDir: acp.sessionsDir });
  assert.deepEqual((await load()).summaries, ["historic"]);
  primary.put("facts.json", { facts: [{ key: "current" }] });
  const entries = await gatherExportEntries(context);
  assert.match(entries.find(entry => entry.name === "memory/facts.json").data, /current/);
  wipeData("memory", context);
  wipeData("chats", context);
  assert.deepEqual(acp.listFacts(), []);
  assert.deepEqual((await load()).summaries, []);
  assert.ok(fs.existsSync(path.join(acp.sessionsDir, "cw.json")));
});

test("interruption after pointer commit resumes from frozen input without replay", async t => {
  const f = fixture(t);
  populate(t, f);
  const put = f.peer.putSync;
  let heads = 0;
  f.peer.putSync = function(k, v) {
    put.call(this, k, v);
    if (k >= 1n << 63n && ++heads === 2) throw Error("interrupted");
  };
  assert.throws(f.open, /interrupted/);
  const pending = f.state();
  assert.equal(pending.complete, false);
  fs.writeFileSync(path.join(f.dataDir, "facts.json"), "stale");
  const store = f.open();
  assert.equal(f.state().directory, pending.directory);
  assert.equal(heads, f.state().count + 1);
  assert.equal(store.get("facts.json").facts.length, 1);
  assert.equal(store.list("mobile/").length, 1);
});

test("interrupted chunks are reused and closed graph windows survive rebuild", t => {
  const f = fixture(t);
  populate(t, f);
  const db = new (require("better-sqlite3"))(path.join(f.dataDir, "memory-graph.db"));
  try {
    db.prepare("INSERT INTO memory_graph_edges VALUES (?,?,?,?,?,?)").run("c", "d", 1, at, at, at);
    db.prepare("INSERT INTO memory_graph_edge_history VALUES (?,?,?,?,?)").run("a", "b", 1, at, at);
  } finally { db.close(); }
  const put = f.peer.putSync;
  f.peer.putSync = function(k, v) {
    if (this.writes === 3) throw Error("chunk failure");
    put.call(this, k, v);
  };
  assert.throws(f.open, /chunk failure/);
  const staged = new Set(f.rows.keys());
  assert.equal(staged.size, 3);
  f.peer.putSync = function(k, v) {
    assert.ok(!staged.has(k));
    put.call(this, k, v);
  };
  const { graph } = views(t, f, f.open());
  assert.deepEqual(graph.getHistorySize(), { live: 1, closed: 1, archived: 1 });
  assert.deepEqual(graph.getNeighbors("c"), []);
  graph.pruneHistoryBefore("2026-01-01");
  assert.deepEqual(views(t, f, f.open()).graph.getHistorySize(), { live: 1, closed: 0, archived: 0 });
});

test("damaged pending backup stops retry before further writes", t => {
  const f = fixture(t);
  populate(t, f);
  f.peer.putSync = () => { throw Error("stop"); };
  assert.throws(f.open, /stop/);
  fs.writeFileSync(path.join(f.root, f.state().directory, "facts.json"), "{}");
  assert.throws(f.open, /Invalid/);
  assert.equal(f.state().complete, false);
});

test("before migration a missing binary preserves local mode and explicit opt-out bypasses the CLI", t => {
  const f = fixture(t);
  const env = { ...f.env("1"), MANA_ELYSIA_BINARY: path.join(f.dir, "missing.exe") };
  const { item } = populate(t, f);
  assert.equal(configuredPrimary(env), null);
  assert.deepEqual(configuredMobileMemoryStore(env).listSummaries(), [item]);
  assert.throws(() => configuredPrimary({ ...env, MANA_ELYSIA_PRIMARY: "1" }), /unavailable/);
  assert.equal(configuredPrimary({ ...env, MANA_ELYSIA_BINARY: process.execPath, MANA_ELYSIA_PRIMARY: "0" }), null);
  assert.equal(fs.existsSync(f.root), false);
});

test("a pending migration cannot silently fall back even if the binary disappears", t => {
  const f = fixture(t);
  const env = { ...f.env("1"), MANA_ELYSIA_BINARY: path.join(f.dir, "missing.exe") };
  f.peer.putSync = () => { throw Error("stop"); };
  assert.throws(f.open, /stop/);
  assert.equal(f.state().complete, false);
  assert.throws(() => configuredPrimary(env), /unavailable/);
  assert.throws(() => configuredMobileMemoryStore({ ...env, MANA_ELYSIA_PRIMARY: "0" }), /Restore/);
});

for (const crashAt of [1, 2]) {
  test("pending snapshot is replaced after crash before source guard " + crashAt, async t => {
    const f = fixture(t);
    const env = f.env("1");
    if (!env.MANA_ELYSIA_BINARY) {
      env.MANA_ELYSIA_BINARY = process.execPath;
      t.mock.method(require("node:child_process"), "execFileSync", (_, args) => {
        const [, , op, k, v] = args;
        if (op === "scan") return [...f.rows].map(pair => pair.join(" ")).join("\n");
        assert.equal(op, "put");
        f.peer.putSync(BigInt(k), BigInt(v));
        return "";
      });
    }
    const local = { MANA_ACP_MEMORY_DIR: f.dataDir, MOBILE_MEMORY_DIR: f.mobileDir };
    const original = configuredMobileMemoryStore(local).saveSummary({ id: "old", summary: "first" });
    const guard = ".elysia-primary-v1.json";
    const rename = fs.renameSync;
    let attempts = 0;
    const crash = t.mock.method(fs, "renameSync", (from, to) => {
      if (path.basename(to) === guard && ++attempts === crashAt) throw Error("power loss");
      return rename(from, to);
    });
    assert.throws(() => configuredPrimary(env), /power loss/);
    crash.mock.restore();
    const pending = f.state();
    assert.equal(pending.complete, false);
    assert.equal(fs.existsSync(path.join(f.dataDir, guard)), crashAt === 2);
    assert.equal(fs.existsSync(path.join(f.mobileDir, guard)), false);

    const write = () => configuredMobileMemoryStore(local).saveSummary({ id: "new", summary: "during outage" });
    let accepted;
    if (crashAt === 1) {
      assert.equal(configuredPrimary(local), null);
      accepted = write();
      createAcpMemoryStore({ dataDir: f.dataDir }).rememberFact({ key: "after", text: "new fact" });
    } else {
      assert.throws(() => configuredPrimary(local), /Restore/);
      assert.throws(write, /Restore/);
      // A mobile-only restart can still see the unguarded second directory.
      accepted = configuredMobileMemoryStore({ ...local, MANA_ACP_MEMORY_DIR: path.join(f.dir, "other") })
        .saveSummary({ id: "new", summary: "during outage" });
    }
    const resumed = configuredPrimary(env);
    const state = f.state();
    assert.equal(state.complete, true);
    assert.notEqual(state.directory, pending.directory);
    assert.notEqual(state.digest, pending.digest);
    for (const dir of [f.dataDir, f.mobileDir]) {
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, guard))), {
        root: f.root, device: "1", digest: state.digest,
      });
    }
    assert.deepEqual(resumed.get("mobile/old"), original);
    assert.deepEqual(resumed.get("mobile/new"), accepted);
    assert.equal(resumed.list("mobile/").length, 2);
    if (crashAt === 1) assert.ok(resumed.get("facts.json").facts.some(item => item.key === "after"));
    await resumed.close();
    assert.throws(write, /Restore/);
    const reopened = configuredPrimary(env);
    assert.deepEqual(reopened.get("mobile/new"), accepted);
    assert.deepEqual(f.state(), state);
    await reopened.close();
  });
}

test("a fresh snapshot preserves new JSON alongside bridge tombstones across repeated crashes", t => {
  const f = fixture(t);
  const legacy = createMobileMemoryStore({ dataDir: f.mobileDir, now: () => at });
  legacy.saveSummary({ id: "deleted", summary: "stale" });
  const open = () => openPrimary({ ...f, device: "1", readBridge: () => [] });
  const rename = fs.renameSync;
  const crash = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === path.join(f.mobileDir, ".elysia-primary-v1.json")) throw Error("power loss");
    return rename(from, to);
  });
  assert.throws(open, /power loss/);
  const first = legacy.saveSummary({ id: "one", summary: "after first" });
  assert.throws(open, /power loss/);
  const second = legacy.saveSummary({ id: "two", summary: "after second" });
  crash.mock.restore();
  const store = open();
  assert.equal(store.get("mobile/deleted"), null);
  assert.deepEqual(store.get("mobile/one"), first);
  assert.deepEqual(store.get("mobile/two"), second);
});

test("guard loss after staging cannot replace the frozen backup", t => {
  const f = fixture(t);
  const put = f.peer.putSync;
  f.peer.putSync = function(k, v) {
    put.call(this, k, v);
    throw Error("staged");
  };
  assert.throws(f.open, /staged/);
  const pending = f.state();
  fs.unlinkSync(path.join(f.mobileDir, ".elysia-primary-v1.json"));
  assert.throws(f.open, /binding mismatch/);
  assert.deepEqual(f.state(), pending);
  assert.equal(f.peer.writes, 1);
});

for (const outage of ["flag unset", "directory missing"]) {
  test("authoritative bridge unavailable after first guard crash: " + outage, async t => {
    const f = fixture(t);
    const env = { ...f.env("1"), MANA_ELYSIA_SUMMARIES: "1" };
    const directory = path.join(f.dir, "summaries-v1");
    const stale = createMobileMemoryStore({ dataDir: f.mobileDir, now: () => at })
      .saveSummary({ id: "deleted", summary: "stale JSON" });
    let live;
    if (env.MANA_ELYSIA_BINARY) {
      const bridge = configuredMobileMemoryStore({ ...env, MANA_ELYSIA_PRIMARY: "0" });
      await bridge.saveSummary(stale);
      await bridge.deleteSummary(stale.id);
      live = await bridge.saveSummary({ id: "live", summary: "bridge only" });
      await bridge.close();
    } else {
      env.MANA_ELYSIA_BINARY = process.execPath;
      live = { ...stale, id: "live", summary: "bridge only" };
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, "fixture"), "");
      const { publication } = require("../elysia-summaries");
      const visible = new Map(publication(new Map(), live));
      t.mock.method(require("node:child_process"), "execFileSync", (_, args) => {
        const [dir, , op, k, v] = args;
        const rows = dir === directory ? visible : f.rows;
        if (op === "scan") return [...rows].map(pair => pair.join(" ")).join("\n");
        assert.equal(op, "put");
        f.peer.putSync(BigInt(k), BigInt(v));
        return "";
      });
    }
    const rename = fs.renameSync;
    const crash = t.mock.method(fs, "renameSync", (from, to) => {
      if (to === path.join(f.dataDir, ".elysia-primary-v1.json")) throw Error("first guard crash");
      return rename(from, to);
    });
    assert.throws(() => configuredPrimary(env), /first guard crash/);
    crash.mock.restore();
    const pending = f.state();
    assert.equal(pending.complete, false);
    const frozen = verifyBackup(f.root, pending, f.dataDir, f.mobileDir);
    assert.equal(frozen.get("mobile/deleted"), null);
    assert.deepEqual(frozen.get("mobile/live"), live);
    const retry = { ...env };
    if (outage === "flag unset") delete retry.MANA_ELYSIA_SUMMARIES;
    else rename(directory, directory + ".offline");
    assert.throws(() => configuredPrimary(retry), /authoritative summary bridge unavailable/i);
    assert.deepEqual(f.state(), pending);
    for (const dir of [f.dataDir, f.mobileDir]) {
      assert.equal(fs.existsSync(path.join(dir, ".elysia-primary-v1.json")), false);
    }
    const peer = require("../elysia-memory").openElysia({
      binary: env.MANA_ELYSIA_BINARY, device: "1", directory: path.join(f.root, "peer"), store: "primary-v1",
    });
    assert.deepEqual(peer.scanSync(), []);
    await peer.close();
    if (outage === "directory missing") rename(directory + ".offline", directory);
    const restored = configuredPrimary(env);
    assert.equal(f.state().complete, true);
    assert.deepEqual(restored.get("mobile/live"), live);
    assert.equal(restored.get("mobile/deleted"), null);
    assert.deepEqual(restored.list("mobile/"), ["mobile/live"]);
    await restored.close();
  });
}

test("a bound pending import also requires its original empty bridge", t => {
  const f = fixture(t);
  createMobileMemoryStore({ dataDir: f.mobileDir, now: () => at })
    .saveSummary({ id: "deleted", summary: "stale JSON" });
  const open = readBridge => openPrimary({ ...f, device: "1", readBridge });
  const put = f.peer.putSync;
  f.peer.putSync = function(k, v) {
    put.call(this, k, v);
    throw Error("staging interrupted");
  };
  assert.throws(() => open(() => []), /staging interrupted/);
  const pending = f.state();
  f.peer.putSync = put;
  for (const read of [undefined, () => null, () => { throw Error("scan failed"); }]) {
    assert.throws(() => open(read), /authoritative summary bridge unavailable/i);
    assert.deepEqual(f.state(), pending);
    assert.equal(f.peer.writes, 1);
  }
  const restored = open(() => []);
  assert.equal(restored.get("mobile/deleted"), null);
  assert.deepEqual(restored.list("mobile/"), []);
  assert.equal(f.state().complete, true);
  assert.equal(open().get("mobile/deleted"), null);
});

test("summary bridge upgrades automatically without reviving stale or deleted JSON",
  { skip: !process.env.MANA_TEST_ELYSIA }, async t => {
    const f = fixture(t);
    const env = { ...f.env("3"), MANA_ELYSIA_SUMMARIES: "1" };
    delete env.MANA_ELYSIA_ENABLED;
    const { item } = populate(t, f);
    const bridge = configuredMobileMemoryStore({ ...env, MANA_ELYSIA_PRIMARY: "0" });
    await bridge.saveSummary(item);
    await bridge.deleteSummary(item.id);
    const current = await bridge.saveSummary({ id: "new", summary: "peer only" });
    await bridge.close();
    const auto = configuredMobileMemoryStore(env);
    assert.deepEqual(await auto.listSummaries(), [current]);
    assert.equal(f.state().complete, true);
    await auto.close();
    const restart = configuredPrimary(env);
    assert.deepEqual(restart.get("mobile/new"), current);
    assert.equal(restart.get("mobile/" + item.id), null);
    assert.equal(restart.get("sessions/cw.json").summary, "historic");
    await restart.close();
  });

test("existing enabled bridge auto-migrates, syncs and refuses split brain after restart",
  { skip: !process.env.MANA_TEST_ELYSIA }, async t => {
    const a = fixture(t), b = fixture(t);
    const { item } = populate(t, a);
    const first = configuredPrimary(a.env("1"));
    const second = configuredPrimary(b.env("2"));
    const left = views(t, a, first), right = views(t, b, second);
    const exchange = async () => {
      let client;
      await first.serveOnce(0, address => { client = second.sync(address); });
      await client;
    };
    await exchange();
    assert.deepEqual(await right.mobile.getSummary(item.id), item);
    assert.ok(right.search.sessionIdsMatching("sunflower").has("s"));
    assert.equal(right.graph.getNeighbors("a")[0].weight, 2);
    await right.mobile.deleteSummary(item.id);
    right.acp.deleteSession("s");
    await exchange();
    assert.equal(await left.mobile.getSummary(item.id), null);
    assert.deepEqual(left.search.listSessionIds(), []);
    await first.close();
    await second.close();
    const restart = configuredPrimary(a.env("1"));
    assert.deepEqual(restart.list("mobile/"), []);
    const env = a.env("1");
    for (const change of [
      { MANA_ELYSIA_BINARY: path.join(a.dir, "missing.exe") },
      { MANA_ELYSIA_ENABLED: "0" }, { MANA_ELYSIA_PRIMARY: "0" },
      { MANA_ELYSIA_DIR: path.join(a.dir, "different") }, { MANA_ELYSIA_DEVICE: "9" },
      { MANA_ELYSIA_DIR: undefined, MANA_ELYSIA_ENABLED: undefined },
    ]) {
      assert.throws(() => configuredMobileMemoryStore({ ...env, ...change }), /primary/);
    }
    await restart.close();
  });
