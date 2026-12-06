// Issue #670: browser CSRF + DNS-rebinding guard.
//
// Any web page open in the user's browser can send requests to
// 127.0.0.1:5005. Two checks stop that without touching Mana's own clients:
// the native launcher, Node/Electron main processes, curl, the MCP server
// and ACP bridge send no Origin header at all, and neither does fetch() from
// the Electron launchers' file:// renderers (checked on Electron 43.4.0;
// their WebSockets send "file://").
//
// - Host: a DNS-rebinding page reaches us under the attacker's own hostname,
//   so only IP literals, "localhost", and hosts listed in MANA_ALLOWED_HOSTS
//   (or the tunnel URL) are accepted. The port isn't checked: rebinding
//   can't be told apart by port, and a tunnel or proxy may rewrite it.
// - Origin, on state-changing methods and WebSocket upgrades: same-origin
//   pages this backend serves (admin UI, mobile PWA), "file://" (Electron
//   renderers' WebSockets), browser extensions (the context-push extension;
//   installing one is already a trust decision), and MANA_ALLOWED_ORIGINS.
//   Chrome's own file:// pages and sandboxed iframes send "null", which
//   stays blocked.
//
// /v1/* and /api/memory* are exempt from the Origin check and allow any CORS
// origin: every route there demands a valid API key (authMiddleware), which
// a cross-site page doesn't have, and Obsidian (app://obsidian.md) calls them.
//
// On top of this, every route and WebSocket needs an admin key unless
// admin-key.js lists it as public, so an allowed Origin (a browser
// extension, say) still gets nothing else without the key.
const net = require("net");
const { presentedDeviceToken, presentsAdminKey, resolvePairedDevice } = require("./admin-key");
const { createCfAccess } = require("./cf-access");

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const EXTENSION_ORIGIN = /^(chrome|moz)-extension:\/\/[a-z0-9-]+$/;
const API_KEY_PATHS = /^\/(v1\/|api\/memory(\/|$))/;
const SATELLITE_WS_PATHS = new Set(["/ws/tray", "/ws/captions"]);

function splitList(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

// "[::1]:5005" -> "::1", "LocalHost.:5005" -> "localhost"
function hostnameOf(hostHeader) {
  const host = String(hostHeader).trim().toLowerCase();
  const ipv6 = /^\[([^\]]+)\](?::\d+)?$/.exec(host);
  if (ipv6) return ipv6[1];
  return host.replace(/:\d+$/, "").replace(/\.$/, "");
}

function isAllowedIpLiteral(ip) {
  let candidate = String(ip || "").toLowerCase();
  if (candidate.startsWith("::ffff:")) {
    candidate = candidate.slice(7);
  }
  const version = net.isIP(candidate);
  if (version === 4) {
    const octets = candidate.split(".").map((n) => Number(n));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return false;
    }
    const [a, b] = octets;
    if (a === 127) return true; // Loopback 127.0.0.0/8
    if (a === 10) return true; // RFC1918 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
    if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale CGNAT 100.64.0.0/10
    return false;
  }
  if (version === 6) {
    if (candidate === "::1" || candidate === "0:0:0:0:0:0:0:1") return true;
    const firstGroup = candidate.split(":")[0] || "";
    const firstVal = parseInt(firstGroup, 16);
    if (Number.isFinite(firstVal)) {
      // fc00::/7 (ULA, includes Tailscale fd7a:115c:a1e0::/48)
      if ((firstVal & 0xfe00) === 0xfc00) return true;
      // fe80::/10 (link-local)
      if ((firstVal & 0xffc0) === 0xfe80) return true;
    }
    return false;
  }
  return false;
}

function isSafeSuffixHost(hostname, suffix) {
  return (
    hostname.endsWith(suffix) &&
    hostname.length > suffix.length &&
    !hostname.includes("..") &&
    /^[a-z0-9.-]+$/.test(hostname)
  );
}

function createRequestGuard(env = process.env, options = {}) {
  let deviceStore = options.deviceStore || null;
  // #470: requests through Cloudflare must carry my Access login (cf-access.js); null when not set up.
  const cfAccess = options.cfAccess !== undefined ? options.cfAccess : createCfAccess({ env });
  const allowedHosts = new Set(["localhost", ...splitList(env.MANA_ALLOWED_HOSTS)]);
  for (const name of ["MANA_TUNNEL_URL", "CLOUDFLARE_TUNNEL_URL"]) {
    try {
      if (env[name]) allowedHosts.add(new URL(env[name]).hostname.toLowerCase());
    } catch {
      // not a URL -- nothing to allow
    }
  }
  // MANA_DESKTOP_ORIGINS is set by the v2 desktop app for its own webview, so
  // it never overwrites the user's MANA_ALLOWED_ORIGINS.
  const allowedOrigins = new Set([
    "file://",
    ...splitList(env.MANA_ALLOWED_ORIGINS),
    ...splitList(env.MANA_DESKTOP_ORIGINS),
  ]);
  const warned = new Set();

  function setDeviceStore(store) {
    deviceStore = store || null;
  }

  function isAllowedHost(req) {
    const header = req.headers.host;
    // Browsers always send Host, so a request without one isn't rebinding.
    if (header === undefined) return true;
    const hostname = hostnameOf(header);
    if (!hostname) return false;
    if (allowedHosts.has(hostname)) return true;
    if (isSafeSuffixHost(hostname, ".ts.net") || isSafeSuffixHost(hostname, ".local")) {
      return true;
    }
    if (net.isIP(hostname) !== 0) {
      return isAllowedIpLiteral(hostname);
    }
    return false;
  }

  function isAllowedOrigin(req) {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    const normalized = String(origin).trim().toLowerCase();
    if (allowedOrigins.has(normalized) || EXTENSION_ORIGIN.test(normalized)) {
      return true;
    }
    try {
      return new URL(normalized).host === String(req.headers.host || "").toLowerCase();
    } catch {
      return false; // "null" and other opaque origins
    }
  }

  function blockReason(req, { upgrade = false } = {}) {
    if (!isAllowedHost(req)) {
      return `Host "${req.headers.host}" is not allowed. Add it to MANA_ALLOWED_HOSTS or configure MANA_TUNNEL_URL / CLOUDFLARE_TUNNEL_URL.`;
    }
    const checkOrigin =
      upgrade || (STATE_CHANGING_METHODS.has(req.method) && !API_KEY_PATHS.test(req.path));
    if (checkOrigin && !isAllowedOrigin(req)) {
      return `Origin "${req.headers.origin}" is not allowed. Add it to MANA_ALLOWED_ORIGINS if it's your own client.`;
    }
    return null;
  }

  // ponytail: capped so a rebinding page cycling hostnames can't grow it.
  function warnOnce(reason) {
    if (warned.has(reason) || warned.size >= 100) return;
    warned.add(reason);
    console.warn(`[Mana] Blocked a request (#670): ${reason}`);
  }

  function middleware(req, res, next) {
    const reason = blockReason(req);
    if (reason) {
      warnOnce(reason);
      return res.status(403).json({ error: reason });
    }
    if (!cfAccess) return next();
    return cfAccess.blockReason(req).then(
      (why) => {
        if (!why) return next();
        warnOnce(why);
        return res.status(403).json({ error: why });
      },
      next,
    );
  }

  // cors()'s per-request options form: reflect allowed origins only.
  function corsOptions(req, callback) {
    callback(null, { origin: isAllowedOrigin(req) || API_KEY_PATHS.test(req.path) });
  }

  // A WebSocket sends the admin key as a header, or -- browser WebSockets
  // (the Electron renderers) can't set headers -- as ?key=.
  // Paired satellite devices send x-device-token, Authorization: Bearer, or ?deviceToken=.
  function upgradeHasKey(req) {
    if (presentsAdminKey(req, env)) return true;
    let parsedUrl = null;
    try {
      parsedUrl = new URL(req.url || "/", "http://localhost");
    } catch {
      return false;
    }
    const key = parsedUrl.searchParams.get("key") || "";
    if (key && presentsAdminKey({ headers: { ...req.headers, "x-admin-token": key }, socket: req.socket }, env)) {
      return true;
    }

    if (deviceStore) {
      const wsPath = parsedUrl.pathname;
      const queryDeviceToken = parsedUrl.searchParams.get("deviceToken") || "";
      const token = presentedDeviceToken(req) || queryDeviceToken;
      if (token) {
        const device = resolvePairedDevice(
          { headers: { ...req.headers, "x-device-token": token }, socket: req.socket },
          deviceStore,
        );
        if (device) {
          if (!SATELLITE_WS_PATHS.has(wsPath)) {
            return "forbidden";
          }
          req.pairedDevice = device;
          if (typeof deviceStore.updateLastSeen === "function") {
            deviceStore.updateLastSeen(device.id);
          }
          return true;
        }
      }
    }
    return false;
  }

  // For the ws servers' 'upgrade' handlers: true if the socket was rejected.
  function rejectUpgrade(req, socket) {
    const reason = blockReason(req, { upgrade: true }) || cfAccess?.blockReasonSync(req);
    if (reason) {
      warnOnce(reason);
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return true;
    }
    const authResult = upgradeHasKey(req);
    if (authResult === true) return false;
    if (authResult === "forbidden") {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return true;
    }
    socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    return true;
  }

  return { corsOptions, isAllowedHost, isAllowedOrigin, middleware, rejectUpgrade, setDeviceStore };
}

module.exports = { createRequestGuard };
