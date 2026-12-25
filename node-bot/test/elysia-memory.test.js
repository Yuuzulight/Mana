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
