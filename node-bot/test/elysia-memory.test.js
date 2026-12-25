"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { createMemoryGraph } = require("../memory-graph");
const { configuredElysia, openElysia, entityKey } = require("../elysia-memory");

const binary = process.env.MANA_TEST_ELYSIA;
const key = "ac".repeat(32);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mana-peer-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return (device, secret = key) => {
    const peer = openElysia({ directory: path.join(root, device), binary, device, key: secret });
    t.after(() => peer.close());
    return peer;
  };
}

async function exchange(server, client) {
  let connection;
  const served = server.serveOnce(0, address => {
    connection = client.sync(address);
    connection.catch(() => {});
  });
  const result = await Promise.allSettled([served]);
  assert.ok(connection, "listener did not start");
  return [...result, ...await Promise.allSettled([connection])].map(r => r.status);
}

test("disabled by default and missing executable leaves SQLite usable", async () => {
  assert.equal(configuredElysia({}), null);
  const elysia = configuredElysia({
    MANA_ELYSIA_ENABLED: "1", MANA_ELYSIA_BINARY: path.join(__dirname, "absent.exe"),
    MANA_ELYSIA_DIR: os.tmpdir(), MANA_ELYSIA_DEVICE: "1",
  });
  const graph = createMemoryGraph({ dbPath: ":memory:", elysia });
  graph.reinforce(["Left", "Right"]);
  assert.equal(graph.getNeighbors("left").length, 1);
  await assert.rejects(elysia.sync("127.0.0.1:1"), /hex key/);
  await assert.rejects(elysia.get(1n), /ENOENT/);
  await graph.close();
  await assert.rejects(elysia.get(1n), /closed/);
});

const real = { skip: !binary && "Set MANA_TEST_ELYSIA to the pinned CLI" };

test("Mana reinforcement survives close and restart with exact u64 prefix scans", real, async t => {
  const open = fixture(t);
  const graph = createMemoryGraph({ dbPath: ":memory:", elysia: open("1") });
  const before = BigInt(Date.now());
  graph.reinforce(["Alice", "Bob"]);
  await graph.close();
  const peer = open("1");
  const activity = await peer.get(entityKey("ALICE"));
  assert.ok(activity >= before && activity <= BigInt(Date.now()));
  assert.equal((await peer.scan()).length, 2);
  const remote = open("2");
  assert.deepEqual(await exchange(peer, remote), ["fulfilled", "fulfilled"]);
  assert.equal(await remote.get(entityKey("alice")), activity);
  const max = 2n ** 64n - 1n;
  await peer.put(max, max);
  assert.deepEqual(await peer.scan("fffffffffffffff"), [[max, max]]);
  await assert.rejects(peer.put(max + 1n, 0n), RangeError);
  await peer.delete(max);
  await peer.close();
  assert.equal(await open("1").get(max), null);
});

test("authenticated sessions reject wrong keys and converge by HLC in both directions", real, async t => {
  const open = fixture(t);
  const a = open("2");
  const b = open("1");
  await a.put(1n, 99n);
  await a.put(2n, 22n);
  const upper = Date.now();
  await delay(20);
  assert.ok(Date.now() > upper, "wall clock must advance between independent writes");
  await b.put(1n, 3n);
  await b.put(3n, 33n);
  const bad = open("3", "bc".repeat(32));
  await bad.put(4n, 44n);
  assert.deepEqual(await exchange(a, bad), ["rejected", "rejected"]);
  assert.equal(await a.get(4n), null);
  assert.equal(await bad.get(1n), null);
  assert.deepEqual(await exchange(a, b), ["fulfilled", "fulfilled"]);
  const expected = [[1n, 3n], [2n, 22n], [3n, 33n]];
  assert.deepEqual(await a.scan(), expected);
  assert.deepEqual(await b.scan(), expected);
  await a.delete(2n);
  assert.deepEqual(await exchange(b, a), ["fulfilled", "fulfilled"]);
  assert.equal(await b.get(2n), null);
  assert.deepEqual(await a.scan(), await b.scan());
});

test("closing a listening peer releases its lock and drains pending writes", real, async t => {
  const open = fixture(t);
  const peer = open("9");
  let closing;
  const session = peer.serveOnce(0, () => { closing = peer.close(); });
  const queued = peer.put(9n, 8n);
  await assert.rejects(session, /serve failed/);
  assert.ok(closing);
  await closing;
  await queued;
  assert.equal(await open("9").get(9n), 8n);
});

test("idle listener expires after 30 seconds and releases queued writes", real, async t => {
  const open = fixture(t);
  const peer = open("9");
  let listening = false;
  const start = performance.now();
  const session = peer.serveOnce(0, () => { listening = true; });
  const queued = peer.put(9n, 8n);
  await assert.rejects(session, /serve failed/);
  assert.ok(listening);
  assert.ok(performance.now() - start >= 29900);
  await queued;
  await peer.close();
  assert.equal(await open("9").get(9n), 8n);
});

const { configuredMobileMemoryStore, createMobileMemoryStore } = require("../mobile-memory-store");
const clock = process.env.MANA_TEST_ELYSIA_CLOCK;

function mobileFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mana-mobile-peer-"));
  const dir = device => path.join(root, device, "summaries-v1");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function open(device, secret = key) {
    const store = configuredMobileMemoryStore({
      MANA_ELYSIA_PRIMARY: "0", MANA_ELYSIA_SUMMARIES: "1", MANA_ELYSIA_BINARY: binary,
      MANA_ACP_MEMORY_DIR: path.join(root, device, "acp"), MOBILE_MEMORY_DIR: path.join(root, device, "mobile"),
      MANA_ELYSIA_DIR: path.dirname(dir(device)), MANA_ELYSIA_DEVICE: device,
      MANA_ELYSIA_KEY: secret,
    });
    t.after(() => store.close());
    return store;
  }
  return { open, dir };
}

test("graph and summaries reject each other with the same base key in either direction", real, async t => {
  const { open, dir } = mobileFixture(t);
  const graph = configuredElysia({
    MANA_ELYSIA_ENABLED: "1", MANA_ELYSIA_BINARY: binary,
    MANA_ELYSIA_DIR: path.dirname(dir("1")), MANA_ELYSIA_DEVICE: "1",
    MANA_ELYSIA_KEY: key,
  });
  t.after(() => graph.close());
  const summaries = open("2");
  const raw = openElysia({ binary, directory: dir("2"), device: "2", store: "summaries" });
  t.after(() => raw.close());
  // A high-bit graph key would be interpreted as a published summary pointer.
  await graph.put(1n << 63n, 123n);
  const saved = await summaries.saveSummary({ id: "safe", summary: "original" });
  const graphRows = await graph.scan();
  const summaryRows = await raw.scan();
  for (const [server, client] of [[graph, summaries], [summaries, graph]]) {
    assert.deepEqual(await exchange(server, client), ["rejected", "rejected"]);
    assert.deepEqual(await graph.scan(), graphRows);
    assert.deepEqual(await raw.scan(), summaryRows);
    assert.deepEqual(await summaries.listSummaries(), [saved]);
  }
});

test("mobile API persists a complete record and reconciles updates and tombstones", real, async t => {
  const { open } = mobileFixture(t);
  let a = open("8");
  const b = open("1");
  const express = require("express");
  const app = express();
  app.use(express.json());
  require("../mobile-routes").registerMobileRoutes(app, {
    mobileAuth: { requireAuth: (req, res, next) => next() },
    mobileMemoryStore: a,
  });
  const http = app.listen(0, "127.0.0.1");
  t.after(() => http.close());
  await require("node:events").once(http, "listening");
  const api = "http://127.0.0.1:" + http.address().port + "/mobile/summaries";
  const input = { id: "trip/雪", title: "Travel", chatId: "c1", summary: "Meet at 旅行 🚆" };
  const response = await fetch(api, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
  assert.equal(response.status, 200);
  const { summary: saved } = await response.json();
  assert.equal(saved.summary, input.summary);
  assert.equal(saved.id, input.id);
  assert.deepEqual((await (await fetch(api + "?prefix=trip/")).json()).summaries, [saved]);
  await a.close();
  a = open("8");
  assert.deepEqual(await a.getSummary(input.id), saved);
  assert.deepEqual(await a.saveSummary({ ...input, summary: "duplicate" }), saved);
  const bad = open("3", "df".repeat(32));
  assert.deepEqual(await exchange(a, bad), ["rejected", "rejected"]);
  assert.deepEqual(await bad.listSummaries(), []);
  const ok = ["fulfilled", "fulfilled"];
  assert.deepEqual(await exchange(a, b), ok);
  assert.deepEqual(await b.getSummary(input.id), saved);
  const other = await b.saveSummary({ id: "home", summary: "Keep me" });
  await a.putSummary({ ...input, summary: "old".repeat(40) });
  const winner = await b.putSummary({ ...input, title: "Updated", summary: "new" });
  assert.deepEqual(await exchange(a, b), ok);
  assert.deepEqual(await exchange(b, a), ok);
  for (const store of [a, b]) {
    assert.deepEqual(await store.getSummary(input.id), winner);
    assert.deepEqual(await store.listSummaries({ prefix: "trip/" }), [winner]);
  }
  await b.deleteSummary(input.id);
  assert.deepEqual(await exchange(a, b), ok);
  assert.deepEqual(await exchange(b, a), ok);
  for (const store of [a, b]) {
    assert.equal(await store.getSummary(input.id), null);
    assert.deepEqual(await store.listSummaries(), [other]);
  }
  await a.close();
  assert.deepEqual(await open("8").listSummaries(), [other]);
});

test("interrupted staging keeps old summary readable after restart and sync", real, async t => {
  const { open, dir } = mobileFixture(t);
  const peer = openElysia({ binary, directory: dir("1"), device: "1", key, store: "summaries" });
  const a = createMobileMemoryStore({ elysia: peer });
  const old = await a.saveSummary({ id: "id", summary: "original" });
  const put = peer.put;
  let count = 0;
  peer.put = (...args) => {
    if (++count === 5) throw new Error("interruption");
    return put(...args);
  };
  await assert.rejects(a.putSummary({ id: "id", summary: "partial" }), /interruption/);
  assert.equal(count, 5);
  await a.close();
  const restarted = open("1");
  const b = open("2");
  assert.deepEqual(await restarted.getSummary("id"), old);
  assert.deepEqual(await exchange(b, restarted), ["fulfilled", "fulfilled"]);
  assert.deepEqual(await b.listSummaries(), [old]);
});

test("equal HLC summary pointers converge on larger device ID", {
  skip: !(binary && clock) && "Set MANA_TEST_ELYSIA and MANA_TEST_ELYSIA_CLOCK",
}, async t => {
  const { open, dir } = mobileFixture(t);
  const a = open("9");
  const b = open("1");
  const winner = await a.saveSummary({ id: "same", summary: "winner" });
  await b.saveSummary({ id: "same", summary: "later loser" });
  for (const id of ["9", "1"]) {
    require("node:child_process").execFileSync(clock, [dir(id), id], { windowsHide: true });
  }
  for (const [server, client] of [[b, a], [a, b]]) {
    assert.deepEqual(await exchange(server, client), ["fulfilled", "fulfilled"]);
    assert.deepEqual(await a.getSummary("same"), winner);
    assert.deepEqual(await b.getSummary("same"), winner);
  }
});

test("unavailable opt-in store cannot replace or expose legacy JSON", async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-fallback-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const legacy = createMobileMemoryStore({ dataDir });
  const record = legacy.saveSummary({ id: "old", summary: "legacy" });
  const unavailable = createMobileMemoryStore({ dataDir, elysia: null });
  await assert.rejects(unavailable.listSummaries(), /configuration/);
  await assert.rejects(unavailable.saveSummary(record), /configuration/);
  assert.deepEqual(createMobileMemoryStore({ dataDir }).listSummaries(), [record]);
});

test("incomplete published payload fails closed for get and prefix scan", real, async t => {
  const { dir } = mobileFixture(t);
  const peer = openElysia({ binary, directory: dir("1"), device: "1", key, store: "summaries" });
  const store = createMobileMemoryStore({ elysia: peer });
  await store.saveSummary({ id: "trip/1", summary: "record" });
  const [[chunk]] = await peer.scan();
  assert.ok(chunk < (1n << 63n));
  await peer.delete(chunk);
  await assert.rejects(store.getSummary("trip/1"), /incomplete/);
  await assert.rejects(store.listSummaries({ prefix: "trip/" }), /incomplete/);
  await store.close();
});
