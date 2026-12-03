const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const WebSocket = require("ws");

const { createApp } = require("../server");
const { createRequestGuard } = require("../request-guard");
const { MobileDeviceStore } = require("../mobile-device-store");
const { createActiveVoiceDevice } = require("../active-voice-device");
const { withServer, useTempDir } = require("./helpers");

useTempDir("MANA_UPLOAD_TMP_DIR");

function freshModule(relPath) {
  delete require.cache[require.resolve(relPath)];
  return require(relPath);
}

function makeDeps(overrides = {}) {
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const tmpFile = path.join(
    os.tmpdir(),
    `mana-sat-devices-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );
  const deviceStore = new MobileDeviceStore(tmpFile);
  return {
    deviceStore,
    cleanup: () => fs.rmSync(tmpFile, { force: true }),
    buildAssistantReply: async (text) => `Reply: ${text}`,
    synthesizeReply: async () => Buffer.from("RIFFfakewav"),
    runWhisperHeard: async () => ({
      heard: "hello mana",
      transcript: "hello mana",
      model: "base",
      language: "en",
    }),
    normalizeUploadedAudio: (file) => ({ tmpPath: file.path, audioPath: file.path }),
    cleanupUploadedAudio: () => {},
    ...overrides,
  };
}

async function pairSatellite(baseUrl, adminToken, name = "Laptop-Sat") {
  const reqRes = await fetch(`${baseUrl}/mobile/pair/request`, {
    method: "POST",
    headers: { "x-admin-token": adminToken },
  });
  assert.equal(reqRes.status, 200);
  const { code } = await reqRes.json();

  const compRes = await fetch(`${baseUrl}/mobile/pair/complete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code,
      deviceName: name,
      deviceType: "satellite",
      platform: "windows",
    }),
  });
  assert.equal(compRes.status, 200);
  return await compRes.json();
}

test("satellite pairing stores deviceType/platform and scopes routes (allowed vs 403 admin)", async () => {
  const prior = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = "sat-test-admin";
  const deps = makeDeps();
  try {
    const app = createApp(deps);
    await withServer(app, async (baseUrl) => {
      const paired = await pairSatellite(baseUrl, "sat-test-admin", "Travel-Laptop");
      assert.equal(paired.device.deviceType, "satellite");
      assert.equal(paired.device.platform, "windows");

      const satHeaders = { "x-device-token": paired.token };

      // Allowed satellite routes
      assert.equal((await fetch(`${baseUrl}/mobile/ping`, { headers: satHeaders })).status, 200);
      assert.equal((await fetch(`${baseUrl}/satellite/status`, { headers: satHeaders })).status, 200);
      assert.equal((await fetch(`${baseUrl}/satellite/active-voice`, { headers: satHeaders })).status, 200);
      assert.equal((await fetch(`${baseUrl}/sessions`, { headers: satHeaders })).status, 200);
      assert.equal((await fetch(`${baseUrl}/characters`, { headers: satHeaders })).status, 200);
      assert.equal((await fetch(`${baseUrl}/mood`, { headers: satHeaders })).status, 200);
      assert.equal((await fetch(`${baseUrl}/perf/status`, { headers: satHeaders })).status, 200);

      const replyRes = await fetch(`${baseUrl}/reply`, {
        method: "POST",
        headers: { ...satHeaders, "content-type": "application/json" },
        body: JSON.stringify({ text: "hi from laptop" }),
      });
      assert.equal(replyRes.status, 200);

      const synthRes = await fetch(`${baseUrl}/synthesize`, {
        method: "POST",
        headers: { ...satHeaders, "content-type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      });
      assert.equal(synthRes.status, 200);

      // Privileged/admin/host-mutation routes MUST return 403 Forbidden
      const forbiddenRoutes = [
        ["GET", "/mobile/devices"],
        ["POST", "/mobile/pair/request"],
        ["POST", "/admin/shutdown"],
        ["GET", "/admin/accounts"],
        ["GET", "/plugins"],
        ["GET", "/skills"],
        ["GET", "/approvals/pending"],
        ["POST", "/models/brain-provider"],
        ["GET", "/editors/workspace"],
        ["GET", "/terminal/runs"],
      ];
      for (const [method, routePath] of forbiddenRoutes) {
        const res = await fetch(`${baseUrl}${routePath}`, { method, headers: satHeaders });
        assert.equal(res.status, 403, `${method} ${routePath} should be 403 for satellite token`);
      }

      // Invalid/unpaired token returns 401
      const badRes = await fetch(`${baseUrl}/reply`, {
        method: "POST",
        headers: { "x-device-token": "wrong-token", "content-type": "application/json" },
        body: JSON.stringify({ text: "nope" }),
      });
      assert.equal(badRes.status, 401);
    });
  } finally {
    deps.cleanup();
    if (prior === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = prior;
  }
});

test("requestGuard allows Tailscale, private LAN, .local, and configured tunnels while blocking untrusted public hosts/IPs", () => {
  const guard = createRequestGuard({
    CLOUDFLARE_TUNNEL_URL: "https://mana.trycloudflare.com",
    MANA_ALLOWED_HOSTS: "custom.mana.internal",
  });

  const allowedHosts = [
    "localhost:5005",
    "127.0.0.1:5005",
    "[::1]:5005",
    "10.0.0.42:5005",
    "172.16.5.10:5005",
    "192.168.1.50:5005",
    "100.64.0.12:5005",
    "100.127.255.1:5005",
    "[fd7a:115c:a1e0::1]:5005",
    "desktop-pc.tailnet-abc.ts.net",
    "desktop-pc.local:5005",
    "mana.trycloudflare.com",
    "custom.mana.internal",
  ];
  for (const host of allowedHosts) {
    assert.equal(guard.isAllowedHost({ headers: { host } }), true, `Expected allowed: ${host}`);
  }

  const blockedHosts = [
    "203.0.113.10:5005",
    "8.8.8.8:5005",
    "100.63.255.1:5005",
    "100.128.0.1:5005",
    "172.32.0.1:5005",
    "untrusted.example.com",
    "evil.ts.net.attacker.com",
  ];
  for (const host of blockedHosts) {
    assert.equal(guard.isAllowedHost({ headers: { host } }), false, `Expected blocked: ${host}`);
  }
});

test("WebSocket upgrades accept paired device tokens on /ws/tray and /ws/captions and disconnect on revoke/rotate", async (t) => {
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const tmpFile = path.join(os.tmpdir(), `mana-ws-sat-${Date.now()}.json`);
  const deviceStore = new MobileDeviceStore(tmpFile);
  t.after(() => fs.rmSync(tmpFile, { force: true }));

  const prior = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = "ws-sat-admin";
  t.after(() => {
    if (prior === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = prior;
  });

  const trayServer = freshModule("../tray-server");
  const captionServer = freshModule("../caption-server");
  const { registerVisionCaptureServer } = freshModule("../vision-capture-server");
  const activeVoiceDevice = createActiveVoiceDevice({
    onSwitch: ({ previous, current }) => {
      trayServer.broadcastTrayNotification({
        type: "voice_interrupt",
        title: "Voice switched",
        text: `Switched to ${current.deviceName}`,
        targetDeviceId: previous.deviceId,
        activeVoiceDeviceId: current.deviceId,
        previousDeviceId: previous.deviceId,
      });
    },
  });

  const app = createApp({
    deviceStore,
    activeVoiceDevice,
    trayServer,
    captionServer,
  });
  app.locals.trayServer = trayServer;
  app.locals.captionServer = captionServer;
  app.locals.broadcastTrayNotification = trayServer.broadcastTrayNotification;

  const server = http.createServer(app);
  const requestGuard = app.locals.requestGuard;
  const getTargetDeviceId = () => activeVoiceDevice.getTargetDeviceId();
  captionServer.registerCaptionServer(server, { path: "/ws/captions", requestGuard, getTargetDeviceId });
  trayServer.registerTrayServer(server, { path: "/ws/tray", requestGuard, getTargetDeviceId });
  registerVisionCaptureServer(server, { path: "/ws/vision-capture", bridge: { setSender() {} }, requestGuard });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));

  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const paired = await pairSatellite(baseUrl, "ws-sat-admin", "LivingRoom-PC");

  const connectWs = (wsPath, options = {}) =>
    new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`, options);
      ws.once("open", () => resolve({ status: "open", ws }));
      ws.once("unexpected-response", (_, res) => resolve({ status: res.statusCode, ws: null }));
      ws.once("error", () => {});
    });

  // Unauthenticated upgrade -> 401
  const unauth = await connectWs("/ws/tray");
  assert.equal(unauth.status, 401);

  // Device token on host-only /ws/vision-capture -> 403
  const visionDenied = await connectWs("/ws/vision-capture", { headers: { "x-device-token": paired.token } });
  assert.equal(visionDenied.status, 403);

  // Device token via x-device-token on /ws/tray and ?deviceToken= on /ws/captions
  const trayConn = await connectWs("/ws/tray", { headers: { "x-device-token": paired.token } });
  assert.equal(trayConn.status, "open");
  const capConn = await connectWs(`/ws/captions?deviceToken=${encodeURIComponent(paired.token)}`);
  assert.equal(capConn.status, "open");

  const trayClosed = new Promise((resolve) => trayConn.ws.once("close", (code) => resolve(code)));
  const capClosed = new Promise((resolve) => capConn.ws.once("close", (code) => resolve(code)));

  // Claim active voice, then revoke device -> closes WS and clears active voice
  const claimRes = await fetch(`${baseUrl}/satellite/active-voice`, {
    method: "POST",
    headers: { "x-device-token": paired.token, "content-type": "application/json" },
    body: JSON.stringify({ source: "wake" }),
  });
  assert.equal(claimRes.status, 200);
  assert.equal(activeVoiceDevice.getTargetDeviceId(), paired.device.id);

  const revokeRes = await fetch(`${baseUrl}/mobile/devices/${paired.device.id}/revoke`, {
    method: "POST",
    headers: { "x-admin-token": "ws-sat-admin" },
  });
  assert.equal(revokeRes.status, 200);

  assert.equal(await trayClosed, 4001);
  assert.equal(await capClosed, 4001);
  assert.equal(activeVoiceDevice.getTargetDeviceId(), null);

  // Revoked token can no longer reconnect
  const reconnect = await connectWs("/ws/tray", { headers: { "x-device-token": paired.token } });
  assert.equal(reconnect.status, 401);
});

test("active-voice-device switches ownership, tags broadcasts, and emits voice_interrupt", async () => {
  const prior = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = "voice-admin";
  const events = [];
  const activeVoiceDevice = createActiveVoiceDevice({
    onSwitch: ({ previous, current }) => {
      events.push({
        type: "voice_interrupt",
        targetDeviceId: previous.deviceId,
        activeVoiceDeviceId: current.deviceId,
        previousDeviceId: previous.deviceId,
      });
    },
  });
  const deps = makeDeps({ activeVoiceDevice });
  try {
    const app = createApp(deps);
    await withServer(app, async (baseUrl) => {
      const satA = await pairSatellite(baseUrl, "voice-admin", "Laptop-A");
      const satB = await pairSatellite(baseUrl, "voice-admin", "Laptop-B");

      // Sat A claims voice
      const c1 = await fetch(`${baseUrl}/satellite/active-voice`, {
        method: "POST",
        headers: { "x-device-token": satA.token, "content-type": "application/json" },
        body: JSON.stringify({ source: "wake" }),
      });
      assert.equal(c1.status, 200);
      assert.equal((await c1.json()).active.deviceId, satA.device.id);
      assert.equal(events.length, 0);

      // Sat B claims voice -> switches and emits voice_interrupt for Sat A
      const c2 = await fetch(`${baseUrl}/satellite/active-voice`, {
        method: "POST",
        headers: { "x-device-token": satB.token, "content-type": "application/json" },
        body: JSON.stringify({ source: "voice" }),
      });
      assert.equal(c2.status, 200);
      const b2 = await c2.json();
      assert.equal(b2.changed, true);
      assert.equal(b2.active.deviceId, satB.device.id);
      assert.equal(events.length, 1);
      assert.equal(events[0].targetDeviceId, satA.device.id);
      assert.equal(events[0].activeVoiceDeviceId, satB.device.id);

      // Sat A cannot release Sat B's ownership
      const relA = await fetch(`${baseUrl}/satellite/active-voice`, {
        method: "DELETE",
        headers: { "x-device-token": satA.token },
      });
      assert.equal((await relA.json()).released, false);
      assert.equal(activeVoiceDevice.getTargetDeviceId(), satB.device.id);

      // Sat B releases its own ownership
      const relB = await fetch(`${baseUrl}/satellite/active-voice`, {
        method: "DELETE",
        headers: { "x-device-token": satB.token },
      });
      assert.equal((await relB.json()).released, true);
      assert.equal(activeVoiceDevice.getTargetDeviceId(), null);
    });
  } finally {
    deps.cleanup();
    if (prior === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = prior;
  }
});
