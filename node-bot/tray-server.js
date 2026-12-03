const WebSocket = require('ws');

let wss_tray = null;
let trayClients = new Set();
let clientDeviceIds = new WeakMap();
let trayOptions = {};

function registerTrayServer(httpServer, options = {}) {
  const path = options.path || '/ws/tray';
  trayOptions = options || {};
  if (wss_tray) return;
  // noServer + a manual path check before handing off to handleUpgrade --
  // NOT `{ server: httpServer, path }`. That shorthand makes ws attach its
  // own 'upgrade' listener that calls abortHandshake(socket, 400) for any
  // path it doesn't own, rather than leaving the socket alone for the next
  // listener. With caption-server.js's identical shorthand also attached to
  // this same httpServer and registered first, every /ws/tray upgrade was
  // getting killed with a 400 before this module ever saw it (confirmed
  // live -- issue #325).
  wss_tray = new WebSocket.Server({ noServer: true });
  wss_tray.on('connection', (socket, req) => {
    try {
      trayClients.add(socket);
      const deviceId = req?.pairedDevice?.id || null;
      if (deviceId) clientDeviceIds.set(socket, deviceId);
      socket.on('close', () => trayClients.delete(socket));
      socket.on('error', () => trayClients.delete(socket));
      // Issue #914: state a newly connected client needs now, not at the
      // next change (the active character, so it loads her model).
      const greeting = options.greeting?.();
      if (greeting) socket.send(JSON.stringify(greeting));
    } catch (e) {}
  });
  httpServer.on('upgrade', (req, socket, head) => {
    if ((req.url || '').split('?')[0] !== path) return;
    // Issue #670: no cross-site page or rebinding host may listen in.
    if (options.requestGuard?.rejectUpgrade(req, socket)) return;
    wss_tray.handleUpgrade(req, socket, head, (ws) => {
      wss_tray.emit('connection', ws, req);
    });
  });
}

function enrichTrayPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const activeVoiceId = trayOptions.getTargetDeviceId?.() || null;
  if (!activeVoiceId) return payload;
  const isSpoken = typeof payload.speak === 'string' && payload.speak.trim().length > 0;
  if (!isSpoken && payload.activeVoiceDeviceId !== undefined) return payload;
  const out = { ...payload };
  if (out.activeVoiceDeviceId === undefined) out.activeVoiceDeviceId = activeVoiceId;
  if (isSpoken && out.targetDeviceId === undefined) out.targetDeviceId = activeVoiceId;
  return out;
}

function broadcastTrayNotification(payload) {
  try {
    const msg = JSON.stringify(enrichTrayPayload(payload));
    for (const c of trayClients) {
      try {
        if (c.readyState === WebSocket.OPEN) c.send(msg);
      } catch (e) {}
    }
  } catch (e) {}
}

function disconnectDevice(deviceId) {
  if (!deviceId) return 0;
  let closed = 0;
  for (const c of Array.from(trayClients)) {
    if (clientDeviceIds.get(c) === deviceId) {
      closed += 1;
      trayClients.delete(c);
      try {
        c.close(4001, 'device_revoked');
      } catch (e) {
        try { c.terminate(); } catch (_) {}
      }
    }
  }
  return closed;
}

function hasTrayClients() {
  for (const c of trayClients) if (c.readyState === WebSocket.OPEN) return true;
  return false;
}

module.exports = { registerTrayServer, broadcastTrayNotification, hasTrayClients, disconnectDevice };
