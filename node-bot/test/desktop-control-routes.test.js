const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");

const { createDesktopControlSession } = require("../desktop-control-session");
const { registerDesktopControlRoutes } = require("../routes/desktop-control");

function startTestApp({ isLocalRequest = () => true, checkAdminAuth = () => true } = {}) {
  const app = express();
  app.use(express.json());
  const desktopControlSession = createDesktopControlSession();
  registerDesktopControlRoutes(app, { desktopControlSession, checkAdminAuth, isLocalRequest });
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        desktopControlSession,
      });
    });
  });
}

describe("desktop-control routes (#1333)", () => {
  let activeServer = null;

  afterEach(async () => {
    if (activeServer) {
      await new Promise((resolve) => activeServer.close(resolve));
      activeServer = null;
    }
  });

  it("supports per-session enable, allow-app/revoke, pause/resume, and stop", async () => {
    const started = await startTestApp();
    activeServer = started.server;
    const { baseUrl } = started;

    const s0 = await fetch(`${baseUrl}/desktop-control/status?sessionId=chat-1`).then((r) => r.json());
    assert.equal(s0.ok, true);
    assert.equal(s0.enabled, false);
    assert.deepEqual(s0.allowedApps, []);

    const enabled = await fetch(`${baseUrl}/desktop-control/enable`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "chat-1", enabled: true }),
    }).then((r) => r.json());
    assert.equal(enabled.enabled, true);

    const allowed = await fetch(`${baseUrl}/desktop-control/allow-app`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "chat-1", app: "C:\\Windows\\notepad.exe", allow: true }),
    }).then((r) => r.json());
    assert.deepEqual(allowed.allowedApps, ["notepad.exe"]);

    const paused = await fetch(`${baseUrl}/desktop-control/pause`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "chat-1", reason: "user_input" }),
    }).then((r) => r.json());
    assert.equal(paused.paused, true);

    const resumed = await fetch(`${baseUrl}/desktop-control/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "chat-1" }),
    }).then((r) => r.json());
    assert.equal(resumed.paused, false);

    const stopped = await fetch(`${baseUrl}/desktop-control/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "chat-1", reason: "escape_key" }),
    }).then((r) => r.json());
    assert.equal(stopped.enabled, false);
    assert.equal(stopped.paused, true);
  });

  it("rejects non-local requests", async () => {
    const started = await startTestApp({ isLocalRequest: () => false });
    activeServer = started.server;

    const res = await fetch(`${started.baseUrl}/desktop-control/status`);
    assert.equal(res.status, 403);
  });
});
