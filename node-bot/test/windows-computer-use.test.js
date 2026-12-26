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
  assert.equal(policy.tools.length, 7);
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
