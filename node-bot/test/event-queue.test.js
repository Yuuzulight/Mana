const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createEventQueue } = require("../utils/event-queue");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "mana-events-"));
  const dbPath = path.join(dir, "queue.db");
  const clock = { t: 0 };
  const handles = [];
  function open() {
    const q = createEventQueue({ dbPath, now: () => clock.t, leaseMs: 5000, retryMs: 100 });
    handles.push(q);
    return q;
  }
  t.after(() => {
    handles.forEach(q => q.close());
    assert.deepEqual(fs.readdirSync(dir), ["queue.db"]);
    fs.rmSync(dir, { recursive: true });
  });
  return { open, clock };
}

test("restart, sleep and gaming collapse missed slots and preserve cadence", async t => {
  const { open, clock } = fixture(t);
  const first = open();
  first.enqueue("outbox", "check-in", 60);
  first.close();
  const q = open();
  clock.t = 60001;
  q.enqueue("outbox", "check-in", 60);
  let calls = 0;
  const run = paused => q.run("outbox", "check-in", () => { calls++; clock.t += 65; }, paused);
  assert.equal(await run(true), false);
  assert.equal(await run(false), true);
  assert.equal(await run(false), false);
  clock.t = 60120;
  assert.equal(await run(false), true);
  assert.equal(calls, 2);
});

test("concurrent consumers, mid-flight arrival and independent directions", async t => {
  const { open } = fixture(t);
  const a = open(), b = open();
  const name = "chat'); DROP TABLE events;--";
  for (const channel of ["inbox", "inbox", "outbox"]) a.enqueue(channel, name);
  let finish;
  const pending = a.run("inbox", name, () => new Promise(resolve => { finish = resolve; }));
  b.enqueue("inbox", name);
  assert.equal(await b.run("inbox", name, assert.fail), false);
  finish();
  await pending;
  let calls = 0;
  for (const channel of ["inbox", "inbox", "outbox"]) await b.run(channel, name, () => calls++);
  assert.equal(calls, 2);
});

test("retry survives close, and expired claim cannot acknowledge a newer claim", async t => {
  const { open, clock } = fixture(t);
  const a = open();
  const key = ["inbox", "self-work"];
  a.enqueue(...key);
  await assert.rejects(a.run(...key, () => { throw Error("busy"); }), /busy/);
  a.close();
  const b = open();
  assert.equal(await b.run(...key, assert.fail), false);
  clock.t = 100;
  let finish;
  const old = b.run(...key, () => new Promise(resolve => { finish = resolve; }));
  clock.t += 5001;
  const c = open();
  await assert.rejects(c.run(...key, () => { throw Error("again"); }));
  finish();
  await old;
  clock.t += 100;
  assert.equal(await c.run(...key, () => {}), true);
  assert.equal(await b.run(...key, assert.fail), false);
  assert.throws(() => b.enqueue(...key, -1), RangeError);
});

test("cron registers one durable reminder sweep and releases it on stop", async t => {
  const { open, clock } = fixture(t);
  const q = open();
  const { createCronScheduler } = require("../../plugins/cron-scheduler/cron-scheduler");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "mana-cron-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const cron = createCronScheduler({ dataDir: dir, now: () => clock.t });
  cron.start(30000, q);
  cron.stop();
  clock.t = 90000;
  let calls = 0;
  const dispatch = { every(name, ms, handler) {
    assert.equal(name, "reminders");
    return q.every(name, ms, async () => { calls++; await handler(); });
  }};
  cron.start(30000, dispatch);
  cron.start(30000, dispatch);
  await new Promise(resolve => setImmediate(resolve));
  cron.stop();
  assert.equal(calls, 1);
});

async function idleReports(queue, startIdle, exercise) {
  const { createApp } = require("../server");
  const { withServer, useTestAdminToken } = require("./helpers");
  const fetch = useTestAdminToken();
  let consolidations = 0;
  let gaming = false;
  const app = createApp({
    eventQueue: queue,
    selfWork: { startIdle, status: () => ({ state: "idle" }) },
    postDeployEval: { maybeRun: async () => false },
    getGamingStatus: () => ({ gamingAppRunning: gaming }),
    triggerIdleConsolidation: async () => { consolidations++; },
  });
  await withServer(app, async base => {
    async function report(idleSeconds = 1300, playing = false) {
      gaming = playing;
      const response = await fetch(base + "/internal/idle-report", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idleSeconds }),
      });
      assert.equal(response.status, 200);
      await new Promise(resolve => setImmediate(resolve));
      return (await response.json()).idleTriggered;
    }
    await exercise(report, () => consolidations);
  });
}

test("rejected idle start retries after backoff without duplicating consolidation", async t => {
  const { open, clock } = fixture(t);
  const queue = open();
  let starts = 0;
  await idleReports(queue, async () => {
    if (++starts === 1) throw Error("offline");
    return { ok: true };
  }, async (report, count) => {
    assert.equal(await report(), true);
    clock.t = 99;
    assert.equal(await report(), false);
    assert.equal(starts, 1);
    clock.t = 100;
    await report(1400, true);
    assert.equal(starts, 1);
    assert.equal(await report(), false);
    await report();
    assert.equal(starts, 2);
    assert.equal(count(), 1);
  });
});

test("restart before lease expiry preserves pending dispatch through activity", async t => {
  const { open, clock } = fixture(t);
  const old = open();
  old.enqueue("inbox", "self-work");
  let finish;
  const abandoned = old.run("inbox", "self-work", () => new Promise(resolve => { finish = resolve; }));
  old.close();
  const queue = open();
  let starts = 0;
  await idleReports(queue, async () => { starts++; }, async (report, count) => {
    clock.t = 1;
    await report();
    await report(10);
    clock.t = 4999;
    await report();
    assert.equal(starts, 0);
    clock.t = 5000;
    await report();
    await report();
    assert.equal(starts, 1);
    assert.equal(count(), 2);
  });
  finish();
  await abandoned;
});

test("resolved GitHub failure stays pending through activity, empty lookup consumes it", async t => {
  const { open, clock } = fixture(t);
  const queue = open();
  let lookups = 0;
  const sw = require("../self-work").createSelfWork({
    ramPercent: () => 50,
    exec: async (cmd, args) => {
      if (cmd === "gh" && args[0] === "issue" && ++lookups === 1) {
        return { code: 1, stderr: "offline", stdout: "" };
      }
      return { code: 0, stdout: "[]", stderr: "" };
    },
  });
  await idleReports(queue, sw.startIdle, async (report, count) => {
    await report();
    assert.equal(lookups, 1);
    clock.t = 50;
    await report(0);
    await report();
    assert.equal(lookups, 1);
    clock.t = 100;
    await report();
    clock.t = 200;
    await report();
    assert.equal(lookups, 2);
    assert.equal(count(), 2);
  });
});
