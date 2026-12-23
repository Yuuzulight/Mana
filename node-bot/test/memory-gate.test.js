// #1596: the memory gate -- private vs public (stream-safe) scope.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  createMemoryGate,
  gateIsPublic,
  parseProcessList,
  listProcessNames,
  captureAppsFromEnv,
  DEFAULT_CAPTURE_APPS,
} = require("../memory-gate");

function setup(options = {}) {
  let clock = Date.parse("2026-12-01T20:00:00.000Z");
  let running = options.running || [];
  let failNext = false;
  const gate = createMemoryGate({
    now: () => new Date(clock).toISOString(),
    pollMs: 0,
    log: () => {},
    listProcesses: async () => {
      if (failNext) {
        failNext = false;
        throw new Error("tasklist failed");
      }
      return running;
    },
    ...options.gate,
  });
  return {
    gate,
    tick: (ms) => {
      clock += ms;
    },
    run: async (apps) => {
      running = apps;
      await gate.poll();
    },
    failNextPoll: () => {
      failNext = true;
    },
  };
}

test("starts private in auto mode with nothing capturing", () => {
  const { gate } = setup();
  assert.equal(gate.isPublic(), false);
  assert.deepEqual(gate.getStatus(), {
    scope: "private",
    mode: "auto",
    reasons: [],
    engagedAt: null,
    detectedApps: [],
    signals: [],
    autoDetect: true,
  });
});

test("auto: a capture app engages stream-safe and records when; closing it disengages", async () => {
  const t = setup();
  t.tick(1000);
  await t.run(["explorer.exe", "OBS64.EXE"]);
  const on = t.gate.getStatus();
  assert.equal(on.scope, "public");
  assert.deepEqual(on.detectedApps, ["obs64.exe"]);
  assert.deepEqual(on.reasons, ["obs64.exe is running"]);
  assert.equal(on.engagedAt, "2026-12-01T20:00:01.000Z");
  assert.equal(t.gate.engagedAt(), "2026-12-01T20:00:01.000Z");

  t.tick(1000);
  await t.run(["explorer.exe"]);
  assert.equal(t.gate.isPublic(), false);
  assert.equal(t.gate.engagedAt(), null);
});

test("a failed process listing keeps what the last poll saw", async () => {
  const t = setup();
  await t.run(["obs64.exe"]);
  t.failNextPoll();
  await t.gate.poll();
  assert.equal(t.gate.isPublic(), true);
});

test("public mode is stream-safe whatever is running", () => {
  const { gate } = setup();
  const status = gate.setMode("public");
  assert.equal(status.scope, "public");
  assert.deepEqual(status.reasons, ["switched on by you"]);
  assert.throws(() => gate.setMode("loud"), /mode must be one of/);
});

test("private mode holds while the same apps run, and drops when a new one starts", async () => {
  const t = setup();
  await t.run(["obs64.exe"]);
  assert.equal(t.gate.setMode("private").scope, "private");
  await t.run(["obs64.exe"]);
  assert.equal(t.gate.isPublic(), false, "the app that was already running doesn't undo the override");

  await t.run(["obs64.exe", "streamlabs desktop.exe"]);
  const status = t.gate.getStatus();
  assert.equal(status.mode, "auto", "a new capture app drops the override");
  assert.equal(status.scope, "public");
});

test("restarting the same capture app invalidates a private override", async () => {
  const t = setup();
  await t.run(["obs64.exe"]);
  t.gate.setMode("private");
  await t.run([]);
  await t.run(["obs64.exe"]);
  assert.equal(t.gate.isPublic(), true);
});

test("signals from other parts of Mana engage it in auto mode", () => {
  const { gate } = setup();
  assert.equal(gate.setSignal("Screen Share", true).scope, "public");
  assert.deepEqual(gate.getStatus().signals, ["screen share"]);
  assert.deepEqual(gate.getStatus().reasons, ["screen share is active"]);
  assert.equal(gate.setSignal("screen share", false).scope, "private");
  assert.throws(() => gate.setSignal("", true), /signal name is required/);
});

test("a capture app reported in the foreground engages it before the next poll", () => {
  const { gate } = setup();
  gate.reportForeground("notepad.exe");
  assert.equal(gate.isPublic(), false);
  gate.reportForeground("obs64.exe");
  assert.equal(gate.isPublic(), true);
});

test("auto-detection can be turned off; manual modes still work", async () => {
  const t = setup({ gate: { autoDetect: false } });
  await t.run(["obs64.exe"]);
  t.gate.reportForeground("obs64.exe");
  assert.equal(t.gate.isPublic(), false);
  assert.equal(t.gate.setMode("public").scope, "public");
});

test("listeners hear each scope change once", async () => {
  const t = setup();
  const seen = [];
  t.gate.onChange((status) => seen.push(status.scope));
  await t.run(["obs64.exe"]);
  await t.run(["obs64.exe"]);
  await t.run([]);
  assert.deepEqual(seen, ["public", "private"]);
});

test("the chosen mode survives a restart when a state path is given", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-gate-"));
  const statePath = path.join(dir, "memory-scope.json");
  const first = createMemoryGate({ statePath, pollMs: 0, log: () => {}, listProcesses: async () => [] });
  first.setMode("public");
  const second = createMemoryGate({ statePath, pollMs: 0, log: () => {}, listProcesses: async () => [] });
  assert.equal(second.getStatus().mode, "public");
  assert.equal(second.isPublic(), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("filterFacts keeps only public facts while stream-safe; old facts count as private", () => {
  const { gate } = setup();
  const facts = [
    { key: "a", visibility: "public" },
    { key: "b", visibility: "private" },
    { key: "c" },
  ];
  assert.equal(gate.filterFacts(facts).length, 3);
  gate.setMode("public");
  assert.deepEqual(gate.filterFacts(facts).map((f) => f.key), ["a"]);
});

test("gateIsPublic: no gate is private, a throwing gate fails closed", () => {
  assert.equal(gateIsPublic(null), false);
  assert.equal(gateIsPublic({ isPublic: () => true }), true);
  assert.equal(gateIsPublic({ isPublic: () => { throw new Error("boom"); } }), true);
});

test("parseProcessList reads tasklist CSV and ps output", () => {
  assert.deepEqual(
    parseProcessList('"obs64.exe","1234","Console","1","123,456 K"\r\n"Explorer.EXE","88","Console","1","9 K"\r\n', "win32"),
    ["obs64.exe", "explorer.exe"],
  );
  assert.deepEqual(parseProcessList("/usr/bin/obs\nbash\n", "linux"), ["obs", "bash"]);
});

test("listProcessNames runs tasklist on Windows and ps elsewhere", async () => {
  const calls = [];
  const execFileFn = (cmd, args, opts, cb) => {
    calls.push([cmd, args]);
    cb(null, cmd === "tasklist" ? '"obs64.exe","1","Console","1","1 K"\r\n' : "obs\n");
  };
  assert.deepEqual(await listProcessNames({ platform: "win32", execFileFn }), ["obs64.exe"]);
  assert.deepEqual(await listProcessNames({ platform: "linux", execFileFn }), ["obs"]);
  assert.deepEqual(calls.map((c) => c[0]), ["tasklist", "ps"]);
  await assert.rejects(listProcessNames({
    platform: "win32",
    execFileFn: (_cmd, _args, _opts, cb) => cb(null, "invalid CSV"),
  }), /No processes/);
});

test("MANA_STREAM_SAFE_APPS replaces the capture app list", () => {
  assert.deepEqual(captureAppsFromEnv({}), DEFAULT_CAPTURE_APPS);
  assert.deepEqual(captureAppsFromEnv({ MANA_STREAM_SAFE_APPS: " Foo.exe, ,bar.exe " }), ["foo.exe", "bar.exe"]);
  assert.deepEqual(captureAppsFromEnv({ MANA_STREAM_SAFE_APPS: "" }), []);
});

test("unknown capture status locks memory until a successful scan", async () => {
  const t = setup({ gate: { pollMs: 60000 } });
  t.gate.start();
  try {
    assert.equal(t.gate.isPublic(), true);
    await t.gate.poll();
    assert.equal(t.gate.isPublic(), false);
    t.failNextPoll();
    await t.gate.poll();
    assert.equal(t.gate.isPublic(), true);
    await t.run([]);
    assert.equal(t.gate.isPublic(), false);
  } finally {
    t.gate.stop();
  }
});

test("a foreground capture survives an older process list", async () => {
  let finish;
  const { gate } = setup({ gate: { listProcesses: () => new Promise(resolve => { finish = resolve; }) } });
  const stale = gate.poll();
  gate.reportForeground("obs64.exe");
  finish(["explorer.exe"]);
  await stale;
  assert.equal(gate.isPublic(), true);
  const next = gate.poll();
  finish([]);
  await next;
  assert.equal(gate.isPublic(), false);
});

test("poll ticks faster than a failing scan share its result instead of starving it", async () => {
  let calls = 0;
  let fail;
  const { gate } = setup({ gate: { listProcesses: () => {
    calls++;
    return new Promise((_, reject) => { fail = reject; });
  } } });
  gate.reportForeground("obs64.exe");
  gate.setMode("private");
  const first = gate.poll();
  const tick = gate.poll();
  gate.reportForeground("obs64.exe");
  assert.equal(calls, 1);
  fail(new Error("slow scan failed"));
  const results = await Promise.all([first, tick]);
  assert.deepEqual(results.map(status => status.scope), ["public", "public"]);
  assert.equal(gate.getStatus().mode, "auto");
});

test("a repeated foreground report cannot hide a second recorder discovered mid-scan", async () => {
  let finish;
  const { gate } = setup({ gate: { listProcesses: () => new Promise(resolve => { finish = resolve; }) } });
  gate.reportForeground("obs64.exe");
  gate.setMode("private");
  const pending = gate.poll();
  gate.reportForeground("obs64.exe");
  finish(["obs64.exe", "streamlabs desktop.exe"]);
  const status = await pending;
  assert.deepEqual(status.detectedApps, ["obs64.exe", "streamlabs desktop.exe"]);
  assert.equal(status.scope, "public");
  assert.equal(status.mode, "auto");
});

test("a scan failure permanently revokes an override even if the same recorder returns", async () => {
  const t = setup();
  await t.run(["obs64.exe"]);
  t.gate.setSignal("recorder", true);
  t.gate.setMode("private");
  t.failNextPoll();
  await t.gate.poll();
  t.gate.setSignal("recorder", false);
  t.gate.setSignal("recorder", true);
  await t.run(["obs64.exe"]);
  assert.equal(t.gate.getStatus().mode, "auto");
  assert.equal(t.gate.isPublic(), true);
});
