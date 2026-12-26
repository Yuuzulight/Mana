const test = require("node:test");
const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const { createSource } = require("../ai/computer-use");
const { createClient, executable, validPath } = require("../ai/computer-use/client");
const { createDesktopControlSession } = require("../desktop-control-session");
const { buildToolPolicy } = require("../ai/tool-source");

test("UIA requires explicit executable, opt-in, live session and approval at dispatch", async () => {
  for (const file of ["", "foo.exe", "C:\\*.exe", "C:\\Discord.exe", "C:\\..\\app.exe"]) {
    assert.equal(validPath(file), false);
    assert.throws(() => createClient({ allow: file }));
  }
  const session = createDesktopControlSession();
  const env = { MANA_WINDOWS_UIA_EXE: "C:\\trusted\\example.exe" };
  let calls = 0, starts = 0, gaming = false;
  const source = createSource({
    session, sessionId: "a", env, isGaming: () => gaming,
    connect: () => {
      starts++;
      return { call: async () => ++calls, close() {} };
    },
  });
  const name = "computer_use__ping";
  assert.deepEqual(source.listToolSchemas(), []);
  env.MANA_WINDOWS_UIA = "1";
  assert.deepEqual(source.listToolSchemas(), []);
  session.setEnabled("a", true);
  const policy = await buildToolPolicy({ tools: [], isKnownTool: () => false }, [source]);
  assert.equal(policy.tools.length, 15);
  await assert.rejects(policy.executeTool(name), /approval/);
  assert.equal(starts, 0);
  session.allowApp("a", "example.exe");
  assert.equal(await policy.executeTool(name), "1");
  assert.equal(await policy.executeTool(name), "2");
  assert.equal(starts, 1);
  await assert.rejects(policy.executeTool("computer_use__click", { hwnd: "1", ref: "r", dry_run: true }), /Invalid/);
  gaming = true;
  await assert.rejects(policy.executeTool(name));
  gaming = false;
  await assert.rejects(source.executeTool("computer_use__fixture_state"));
  session.revokeApp("a", "example.exe");
  await assert.rejects(policy.executeTool(name));
  session.pause("a");
  await assert.rejects(policy.executeTool(name));
  assert.equal(calls, 2);
  source.close();
});

test("revocation cancels the exclusive UIA action even with other desktop tools available", () => {
  const session = createDesktopControlSession();
  session.setEnabled("a", true);
  session.allowApp("a", "example.exe");
  const handle = session.beginAction("a", { uiaApp: "example.exe" });
  assert.throws(() => session.beginAction("a"), /already in progress/);
  session.revokeApp("a", "example.exe");
  assert.equal(handle.signal.aborted, true);
  assert.equal(handle.isCurrent(), false);
  handle.finish();
});

const skip = process.platform !== "win32" || !existsSync(executable);
test("private desktop enforces refs, privacy, dry-run, focus, and verifies UIA effects", { skip }, async t => {
  const { call, close } = createClient({ fixture: true });
  t.after(close);
  const ping = await call("ping");
  assert.ok(ping.fixture);
  const windows = await call("list_windows");
  assert.notEqual(ping.pid, ping.fixturePid);
  assert.equal(windows.length, 2);
  assert.ok(windows.every(w => w.pid === ping.fixturePid && w.bounds.width > 0));
  const { hwnd } = windows.find(w => w.title === "Mana fixture");
  const alternate = windows.find(w => w.title === "Mana alternate").hwnd;
  const snapshot = async () => {
    const { elements } = await call("snapshot", { hwnd });
    assert.doesNotMatch(JSON.stringify(elements), /canary|secret/i);
    assert.equal(elements.filter(e => e.controlType === "Edit").length, 1);
    return { ref: elements.find(e => e.name === "Count").ref, hwnd };
  };
  await assert.rejects(call("focus_window", { hwnd: "0" }));
  const childHandle = (await call("fixture_state")).focus;
  assert.ok(childHandle !== "0" && childHandle !== hwnd);
  await assert.rejects(call("focus_window", { hwnd: childHandle }));
  await call("focus_window", { hwnd: alternate, dryRun: true });
  assert.equal((await call("fixture_state")).active, hwnd);
  const stale = await snapshot();
  await snapshot();
  await assert.rejects(call("click", stale));
  await assert.rejects(call("click", { ...await snapshot(), hwnd: alternate }));
  await assert.rejects(call("click", { hwnd, ref: "forged" }));
  await assert.rejects(call("type", { ...await snapshot(), text: "bad" }));
  const edit = async () => ({ hwnd, ref: (await call("snapshot")).elements.find(e => e.name === "Input").ref });
  await assert.rejects(call("hotkey", { ...await edit(), key: "Win+R" }));
  await call("type", { ...await edit(), text: "dry", dryRun: true });
  await call("click", { ...await snapshot(), dryRun: true });
  const target = await snapshot();
  assert.equal((await call("fixture_drift")).active, alternate);
  await assert.rejects(call("click", target));
  await assert.rejects(call("snapshot", { hwnd }));
  const state = await call("fixture_state");
  assert.equal(state.clicks, 0);
  assert.equal(state.text, "");
  await call("focus_window", { hwnd });
  const input = await edit();
  const typed = await call("type", { ...input, text: "hello \u2605" });
  assert.ok(typed.phases.dispatch < 1000, "Unexpected UIA auto-focus wait on type");
  await call("hotkey", { ...input, key: "Ctrl+A" });
  assert.equal((await call("fixture_state")).selected, "hello \u2605");
  const clicked = await call("click", await snapshot());
  assert.ok(clicked.phases.dispatch < 1000, "Unexpected UIA auto-focus wait on click");
  assert.equal((await call("fixture_state")).clicks, 1);
  assert.equal((await call("ping")).pid, ping.pid);
});

test("emergency stop rejects pending RPC and terminates persistent helper", { skip }, async () => {
  const session = createDesktopControlSession();
  session.setEnabled("a", true);
  session.allowApp("a", "example.exe");
  let client;
  const source = createSource({
    session, sessionId: "a", isGaming: () => false,
    env: { MANA_WINDOWS_UIA: "1", MANA_WINDOWS_UIA_EXE: "C:\\trusted\\example.exe" },
    connect: () => (client = createClient({ fixture: true })),
  });
  try {
    const result = source.executeTool("computer_use__ping");
    await Promise.resolve();
    assert.ok(client);
    session.stop("a");
    await assert.rejects(result, /stopped/);
    await client.exited;
    await assert.rejects(client.call("ping"), /closed/);
  } finally { await source.close(); }
});

const { lookup, localGrounder, MockVisionGrounder } = require("../ai/computer-use/vision");

async function isolated(t) {
  const { call, close } = createClient({ fixture: true });
  t.after(close);
  const { fixturePid } = await call("ping");
  const windows = await call("list_windows");
  assert.ok(windows.every(w => w.pid === fixturePid));
  const { hwnd } = windows.find(w => w.title === "Mana fixture");
  const { elements } = await call("snapshot", { hwnd });
  const ref = key => elements.find(e => e.name === key || e.automationId === key).ref;
  return { call, hwnd, ref, state: () => call("fixture_state") };
}

test("native patterns validate dry runs and change independent fixture state", { skip }, async t => {
  const { call, hwnd, ref, state } = await isolated(t);
  const before = await state();
  const steps = [["toggle", "check"], ["select", "Row 1"], ["scroll", "items"]];
  for (const dryRun of [true, false]) {
    for (const [method, key] of steps)
      await call(method, { hwnd, ref: ref(key), direction: "down", dryRun });
    if (dryRun) assert.deepEqual(await state(), before);
  }
  const { enabled, index, top } = await state();
  assert.deepEqual([enabled, index, top], [true, 1, 1]);
  await assert.rejects(call("toggle", { hwnd, ref: ref("input") }));
});

test("pixel validation rejects client edges, protected edits, stale frames and drift", { skip }, async t => {
  const { call, hwnd, state } = await isolated(t);
  const before = await state();
  const capture = () => call("capture_window", { hwnd });
  const preview = await call("capture_window", { hwnd, dryRun: true });
  assert.equal(preview.png, undefined);
  assert.deepEqual(preview.bounds, before.bounds);
  for (const [x,y] of [[-1,50],[0,-1],[before.width,0],[0,before.height],[1.5,50],[10,95],[10,130]]) {
    const { captureId } = await capture();
    await assert.rejects(call("type_at_point", { hwnd, captureId, x, y, text: "blocked" }));
  }
  const old = await capture();
  await capture();
  await assert.rejects(call("click_point", { hwnd, captureId: old.captureId, x: 10, y: 50 }));
  for (const [method,y] of [["click_point",50],["type_at_point",10]]) {
    const { captureId } = await capture();
    await call(method, { hwnd, captureId, x: 10, y, text: "preview", dryRun: true });
  }
  assert.deepEqual(await state(), before);
  const { captureId } = await capture();
  await call("fixture_drift");
  await assert.rejects(call("click_point", { hwnd, captureId, x: 10, y: 50 }));
  assert.equal((await state()).clicks, 0);
});

test("only complete misses invoke the deterministic local adapter, exactly once", { skip }, async t => {
  const { call, hwnd, state } = await isolated(t);
  const mock = new MockVisionGrounder({ counter: { x: 10, y: 50 }, editor: { x: 10, y: 10 } });
  const calls = [];
  const rpc = (method, args) => { calls.push(method); return call(method, args); };
  await lookup(rpc, mock, "click", { hwnd, target: "Count" });
  assert.deepEqual(calls.splice(0), ["snapshot", "click"]);
  await lookup(rpc, mock, "click", { hwnd, target: "counter", dryRun: true });
  assert.deepEqual(calls.splice(0), ["snapshot"]);
  await assert.rejects(lookup(rpc, localGrounder({}, mock), "click", { hwnd, target: "counter" }), /disabled/);
  assert.deepEqual(calls.splice(0), ["snapshot"]);
  await lookup(rpc, mock, "click", { hwnd, target: "counter" });
  await lookup(rpc, mock, "type", { hwnd, target: "editor", text: "exact" });
  assert.deepEqual(calls, ["snapshot", "capture_window", "click_point", "snapshot", "capture_window", "type_at_point"]);
  assert.equal((await state()).clicks, 2);
  assert.equal((await state()).text, "exact");
});

test("lookup refuses uncertain snapshots and invalid local coordinates without dispatch", async () => {
  for (const snapshot of [{ elements: [], truncated: true }, { elements: [{ name: "x" }, { name: "x" }], truncated: false }, { elements: [] }, { elements: [], truncated: false }]) {
    const calls = [];
    const rpc = async method => {
      calls.push(method);
      return method === "snapshot" ? snapshot : { bounds: { width: 10, height: 10 } };
    };
    const mock = new MockVisionGrounder({ x: { x: 10, y: 0 } });
    await assert.rejects(lookup(rpc, mock, "click", { hwnd: "1", target: "x" }), /Ambiguous|Invalid vision/);
    assert.deepEqual(calls, snapshot.truncated !== false || snapshot.elements.length ? ["snapshot"] : ["snapshot", "capture_window"]);
  }
});

test("registry refuses malformed point args and revocation during grounding blocks dispatch", async t => {
  const session = createDesktopControlSession();
  session.setEnabled("a", true);
  session.allowApp("a", "example.exe");
  const calls = [];
  const source = createSource({
    session, sessionId: "a", isGaming: () => false,
    env: { MANA_WINDOWS_UIA: "1", MANA_WINDOWS_UIA_EXE: "C:\\trusted\\example.exe", MANA_WINDOWS_LOCAL_VLM: "1" },
    visionAdapter: { async locate() {
      session.revokeApp("a", "example.exe");
      return { x: 1, y: 1 };
    } },
    connect: () => ({ close() {}, async call(method) {
      calls.push(method);
      return method === "snapshot" ? { elements: [], truncated: false } : { bounds: { width: 2, height: 2 } };
    } }),
  });
  t.after(() => source.close());
  for (const x of [-1, 0.5, "1"]) {
    await assert.rejects(source.executeTool("computer_use__click_point",
      { hwnd: "1", captureId: "id", x, y: 0 }), /Invalid/);
  }
  await assert.rejects(source.executeTool("computer_use__lookup_click", { hwnd: "1", target: "missing" }), /interrupted/);
  assert.deepEqual(calls, ["snapshot", "capture_window"]);
});

async function canvasFixture(t) {
  const { call, state } = await isolated(t);
  const hwnd = (await call("list_windows")).find(w => w.title === "Mana alternate").hwnd;
  await call("focus_window", { hwnd });
  const snapshot = await call("snapshot", { hwnd });
  assert.deepEqual(snapshot.elements, []);
  assert.equal(snapshot.truncated, false);
  assert.equal((await state()).canvasChildren, 0);
  const point = async () => {
    const { captureId, bounds, dpi } = await call("capture_window", { hwnd });
    assert.deepEqual(bounds, (await state()).canvasBounds);
    assert.equal(dpi, (await state()).canvasDpi);
    return { hwnd, captureId, x: 40, y: 24 };
  };
  return { call, state, hwnd, point };
}

test("childless canvas receives exact targeted messages after automatic lookup misses", { skip }, async t => {
  const { call, state, hwnd } = await canvasFixture(t);
  const mock = new MockVisionGrounder({ count: { x: 40, y: 24 }, input: { x: 40, y: 72 } });
  const calls = [];
  const rpc = (name, args) => { calls.push(name); return call(name, args); };
  const text = "Mana \u2605";
  await lookup(rpc, mock, "click", { hwnd, target: "count" });
  await lookup(rpc, mock, "type", { hwnd, target: "input", text });
  assert.deepEqual(calls, ["snapshot", "capture_window", "click_point", "snapshot", "capture_window", "type_at_point"]);
  const s = await state();
  assert.equal(s.canvasClicks, 1);
  assert.equal(s.canvasText, text);
  assert.equal(s.messages, 4 + text.length);
  assert.equal(s.clicks, 0);
  assert.equal(s.text, "");
});

test("canvas dry runs, stale tokens, invalid text, bounds and wrong targets send zero messages", { skip }, async t => {
  const { call, state, point, hwnd } = await canvasFixture(t);
  const before = await state();
  await call("click_point", { ...await point(), dryRun: true });
  await call("type_at_point", { ...await point(), y: 72, text: "preview", dryRun: true });
  for (const invalid of [{ hwnd: "0" }, { x: -1 }, { y: -1 }, { x: before.canvasBounds.width },
    { y: before.canvasBounds.height }, { x: 1.2 }, { captureId: "stale" }]) {
    await assert.rejects(call("click_point", { ...await point(), ...invalid }));
  }
  for (const text of ["", "a\nb", "x".repeat(257), "\u{1F600}"]) {
    await assert.rejects(call("type_at_point", { ...await point(), y: 72, text }));
  }
  const stale = await point();
  await point();
  await assert.rejects(call("click_point", stale));
  assert.deepEqual(await state(), before);
  const painted = await point();
  await call("fixture_repaint");
  await assert.rejects(call("click_point", painted));
  assert.deepEqual(await state(), before);
  const used = await point();
  await call("click_point", used);
  await assert.rejects(call("click_point", used));
  assert.equal((await state()).messages, 2);
  const drift = await point();
  const main = (await call("list_windows")).find(w => w.hwnd !== hwnd);
  await call("focus_window", { hwnd: main.hwnd });
  await assert.rejects(call("click_point", drift));
  await assert.rejects(call("click_point", { ...drift, hwnd: main.hwnd }));
  assert.equal((await state()).messages, 2);
  assert.equal((await state()).clicks, 0);
});

function instrumentLookup(t, call) {
  const session = createDesktopControlSession();
  session.setEnabled("a", true);
  session.allowApp("a", "example.exe");
  const calls = [];
  const source = createSource({
    session, sessionId: "a", isGaming: () => false,
    env: { MANA_WINDOWS_UIA: "1", MANA_WINDOWS_UIA_EXE: "C:\\trusted\\example.exe", MANA_WINDOWS_LOCAL_VLM: "1" },
    visionAdapter: { async locate() { calls.push("grounder"); return null; } },
    connect: () => ({
      close() {},
      call(method, ...args) { calls.push(method); return call(method, ...args); },
    }),
  });
  t.after(() => source.close());
  return { calls, click: (hwnd, target) => source.executeTool("computer_use__lookup_click", { hwnd, target }) };
}

test("depth-limited helper snapshot blocks capture and grounding before any action", { skip }, async t => {
  const { call, hwnd, state } = await isolated(t);
  await call("fixture_depth");
  const snapshot = await call("snapshot", { hwnd });
  assert.equal(snapshot.truncated, true);
  assert.ok(snapshot.elements.length < 80);
  assert.ok(!snapshot.elements.some(e => e.automationId === "beyondDepth"));
  const { calls, click } = instrumentLookup(t, call);
  const before = await state();
  await assert.rejects(click(hwnd, "beyondDepth"), /incomplete/);
  await assert.rejects(click(hwnd, "Count"), /incomplete/);
  assert.deepEqual(calls, ["snapshot", "snapshot"]);
  assert.deepEqual(await state(), before);
});

test("helper and registry retain full names and IDs sharing 256-character prefixes", { skip }, async t => {
  const { call, hwnd, state } = await isolated(t);
  await call("fixture_ids");
  const ids = "x".repeat(256), names = "y".repeat(256);
  const { elements, truncated } = await call("snapshot", { hwnd });
  assert.equal(truncated, false);
  for (const suffix of ["A", "B"]) {
    assert.ok(elements.some(e => e.automationId === ids + suffix && e.name === names + suffix));
  }
  const { calls, click } = instrumentLookup(t, call);
  await assert.rejects(click(hwnd, ids), /Ambiguous/);
  await assert.rejects(click(hwnd, names), /Ambiguous/);
  assert.deepEqual(calls.splice(0), ["snapshot", "snapshot"]);
  await click(hwnd, ids + "B");
  const first = await state();
  assert.deepEqual([first.firstClicks, first.secondClicks], [0, 1]);
  await click(hwnd, names + "A");
  const second = await state();
  assert.deepEqual([second.firstClicks, second.secondClicks], [1, 1]);
  assert.deepEqual(calls, ["snapshot", "click", "snapshot", "click"]);
});
