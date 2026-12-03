const WebSocket = require('ws');

let wss = null;
let clients = new Set();
let clientDeviceIds = new WeakMap();
let captionOptions = {};

function registerCaptionServer(httpServer, options = {}) {
  const path = options.path || '/ws/captions';
  captionOptions = options || {};
  if (wss) return;
  // noServer + a manual path check before handing off to handleUpgrade --
  // see tray-server.js's identical fix (issue #325) for why: the
  // `{ server: httpServer, path }` shorthand makes ws attach its own
  // 'upgrade' listener that aborts the handshake with 400 for any path it
  // doesn't own, instead of leaving the socket for the next listener --
  // which broke /ws/tray whenever this module was registered first.
  wss = new WebSocket.Server({ noServer: true });
  wss.on('connection', (socket, req) => {
    try {
      clients.add(socket);
      const deviceId = req?.pairedDevice?.id || null;
      if (deviceId) clientDeviceIds.set(socket, deviceId);
      socket.on('close', () => clients.delete(socket));
      socket.on('error', () => clients.delete(socket));
    } catch (e) {}
  });
  httpServer.on('upgrade', (req, socket, head) => {
    if ((req.url || '').split('?')[0] !== path) return;
    // Issue #670: no cross-site page or rebinding host may listen in.
    if (options.requestGuard?.rejectUpgrade(req, socket)) return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });
}

function broadcastCaption(captionObj) {
  // captionObj: { text, words: [{word,startMs,endMs}], sessionId?, source?, targetDeviceId? }
  if (!wss) return;
  const activeVoiceId = captionOptions.getTargetDeviceId?.() || null;
  const enriched = captionObj && typeof captionObj === 'object' && activeVoiceId
    ? {
        activeVoiceDeviceId: activeVoiceId,
        targetDeviceId: captionObj.targetDeviceId ?? activeVoiceId,
        ...captionObj,
      }
    : captionObj;
  const payload = JSON.stringify({ type: 'caption', ts: Date.now(), payload: enriched });
  for (const c of Array.from(clients)) {
    try {
      if (c.readyState === WebSocket.OPEN) c.send(payload);
    } catch (e) {}
  }
}

function disconnectDevice(deviceId) {
  if (!deviceId) return 0;
  let closed = 0;
  for (const c of Array.from(clients)) {
    if (clientDeviceIds.get(c) === deviceId) {
      closed += 1;
      clients.delete(c);
      try {
        c.close(4001, 'device_revoked');
      } catch (e) {
        try { c.terminate(); } catch (_) {}
      }
    }
  }
  return closed;
}

module.exports = { registerCaptionServer, broadcastCaption, disconnectDevice };
