const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const express = require("express");

const { requireAdminKeyByDefault } = require("../admin-key");
const { createMobileAuth, hashPasscode } = require("../mobile-auth");
const { MobileDeviceStore } = require("../mobile-device-store");
const { registerMobileTaskHandoffs } = require("../mobile-task-handoffs");
const { createApp } = require("../server");
const { createPauseGate } = require("../utils/pause-gate");
const { withServer } = require("./helpers");

function mobileAuth() {
  let now = Date.now();
  const auth = createMobileAuth({
    passcodeHash: hashPasscode("2468"),
    sessionSecret: "task-handoffs-test-session-secret",
    now: () => now,
  });
  return { auth, expire: () => { now += 13 * 3600_000; } };
}

function isolatedDeviceStore(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mana-phone-tasks-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return new MobileDeviceStore(path.join(root, "devices.json"));
}

function post(body, headers = {}) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  };
}

test("the real mobile app route resumes only the paired phone's reviewed self-work pause", async (t) => {
  const deviceStore = isolatedDeviceStore(t);
  const { auth, expire } = mobileAuth();
  const gate = createPauseGate();
  gate.pause();
  const selfWork = {
    status: () => ({
      state: "running",
      issue: 706,
      title: "Review the draft",
      paused: gate.paused,
      worktree: "/home/user/private-worktree",
      log: [{ text: "sensitive log entry" }],
    }),
    pause: () => gate.pause(),
    resume: (note) => gate.resume(note),
    getPauseId: () => gate.pauseId,
    chatToolSource: () => null,
  };
  const env = { ...process.env, ADMIN_TOKEN: "test-pairing-admin-token" };
  const app = createApp({ mobileAuth: auth, deviceStore, selfWork, env });
  app.locals.MOBILE_APP_ENV = env;

  await withServer(app, async (base) => {
    const page = await fetch(`${base}/mobile/app/`);
    assert.match(await page.text(), /id="openPausedTasksButton"/);
    const satelliteToken = "test-satellite-token";
    deviceStore.addDevice({ token: satelliteToken, deviceType: "satellite" });
    const unlock = await (await fetch(`${base}/mobile/auth/unlock`, post({ passcode: "2468" }))).json();
    const session = { Authorization: `Bearer ${unlock.token}` };
    const { code } = await (await fetch(`${base}/mobile/pair/request`, post({}, { "X-Admin-Token": env.ADMIN_TOKEN }))).json();
    const pair = await fetch(`${base}/mobile/pair/complete`, post({ code, deviceName: "Test phone", deviceType: "mobile" }));
    assert.equal(pair.status, 200);
    const { token, device } = await pair.json();
    const phone = { "X-Device-Token": token };
    const pairedSession = { ...session, ...phone };
    const list = `${base}/mobile/tasks/paused`;
    const resume = `${base}/mobile/tasks/resume`;

    assert.equal((await fetch(list)).status, 401);
    assert.equal((await fetch(list, { headers: phone })).status, 401);
    assert.equal((await fetch(list, { headers: session })).status, 403);
    const satellite = { ...session, "X-Device-Token": satelliteToken };
    assert.equal((await fetch(list, { headers: satellite })).status, 403);
    assert.equal((await fetch(resume, post({ id: "self-work", pauseId: gate.pauseId }, satellite))).status, 403);
    assert.equal((await fetch(`${base}/approvals/pending`, { headers: pairedSession })).status, 403);
    assert.equal((await fetch(`${base}/background-tasks/self-work/resume`, post({}, pairedSession))).status, 403);

    const firstList = await fetch(list, { headers: pairedSession });
    assert.equal(firstList.headers.get("cache-control"), "no-store");
    const { tasks: [first] } = await firstList.json();
    assert.deepEqual(first, { id: "self-work", pauseId: gate.pauseId, kind: "self-work", title: "#706: Review the draft" });
    gate.resume();
    gate.pause();
    assert.notEqual(gate.pauseId, first.pauseId);
    assert.equal((await fetch(resume, post({ id: first.id, pauseId: first.pauseId }, pairedSession))).status, 409);
    assert.equal(gate.paused, true);

    const current = { id: first.id, pauseId: gate.pauseId, note: "I reviewed the draft on my phone." };
    const results = await Promise.all([
      fetch(resume, post(current, pairedSession)),
      fetch(resume, post(current, pairedSession)),
    ]);
    assert.deepEqual(results.map((response) => response.status).sort(), [200, 409]);
    assert.equal(await gate.wait(), current.note);
    assert.deepEqual(await (await fetch(list, { headers: pairedSession })).json(), { tasks: [] });

    deviceStore.revokeDevice(device.id);
    assert.equal((await fetch(list, { headers: pairedSession })).status, 403);
    expire();
    assert.equal((await fetch(list, { headers: pairedSession })).status, 401);
  });
});

test("the phone lists only an active paused research job and can hand back its note", async (t) => {
  const deviceStore = isolatedDeviceStore(t);
  deviceStore.addDevice({ token: "phone", deviceType: "mobile" });
  const { auth } = mobileAuth();
  const gate = createPauseGate();
  const cancellingGate = createPauseGate();
  gate.pause();
  cancellingGate.pause();
  const researchJobs = new Map([
    ["active", { id: "active", status: "running", question: "Compare reports at /home/user/private api_key=test_secret_value", gate }],
    ["stopping", { id: "stopping", status: "running", cancelRequested: true, question: "Stop me", gate: cancellingGate }],
    ["running", { id: "running", status: "running", question: "Working already", gate: createPauseGate() }],
  ]);
  const app = express();
  const router = express.Router();
  app.use(requireAdminKeyByDefault(process.env, { deviceStore }), express.json());
  registerMobileTaskHandoffs(router, { requireAuth: auth.requireAuth, deviceStore, backgroundTaskSources: { researchJobs } });
  app.use("/mobile", router);

  await withServer(app, async (base) => {
    const headers = { Authorization: `Bearer ${auth.unlock("2468").token}`, "X-Device-Token": "phone" };
    const hidden = { id: "research:stopping", pauseId: cancellingGate.pauseId };
    const list = await fetch(`${base}/mobile/tasks/paused`, { headers });
    assert.equal(list.status, 200);
    const task = { id: "research:active", pauseId: gate.pauseId, kind: "research", title: "Compare reports at [local path] api_key=[redacted]" };
    assert.deepEqual(await list.json(), { tasks: [task] });
    const resume = (body) => fetch(`${base}/mobile/tasks/resume`, post(body, headers));
    assert.equal((await resume(hidden)).status, 409);
    assert.equal((await resume({ ...task, note: [] })).status, 400);
    assert.equal((await resume({ ...task, note: "Use the newer report" })).status, 200);
    assert.equal(await gate.wait(), "Use the newer report");
  });
});
