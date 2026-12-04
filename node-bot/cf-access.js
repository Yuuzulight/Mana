// #470: Mana's own check that a request through the Cloudflare Tunnel came
// past Cloudflare Access as me, so a loose Access policy (open signup, the
// wrong email) can't let anyone else through to the passcode prompt.
//
// Set MANA_CF_ACCESS_TEAM (my Zero Trust team name, or its
// <team>.cloudflareaccess.com domain), MANA_CF_ACCESS_AUD (the Access
// application's audience tag) and MANA_CF_ACCESS_EMAILS (comma list). Then
// every request that reached Mana through Cloudflare (it carries cf-ray or
// cf-connecting-ip, or its Host is the tunnel's) needs a valid
// Cf-Access-Jwt-Assertion: RS256, signed by the team's current keys, my
// audience, my team as issuer, not expired, and one of my emails.
// Local requests carry none of that and are untouched.
const crypto = require("crypto");

const SKEW_S = 60;
const KEYS_TTL_MS = 60 * 60 * 1000;
const REFETCH_GAP_MS = 30 * 1000; // an unknown kid refetches at most this often

function splitList(value) {
  return String(value || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function teamDomain(team) {
  const t = String(team || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0];
  if (!t) return "";
  return t.includes(".") ? t : `${t}.cloudflareaccess.com`;
}

function b64urlJson(part) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

// null when it's not switched on at all; otherwise { domain, aud, emails, missing }.
function accessConfig(env = process.env) {
  const domain = teamDomain(env.MANA_CF_ACCESS_TEAM);
  const aud = String(env.MANA_CF_ACCESS_AUD || "").trim();
  const emails = splitList(env.MANA_CF_ACCESS_EMAILS);
  if (!domain && !aud && !emails.length) return null;
  const missing = [
    !domain && "MANA_CF_ACCESS_TEAM",
    !aud && "MANA_CF_ACCESS_AUD",
    !emails.length && "MANA_CF_ACCESS_EMAILS",
  ].filter(Boolean);
  return { domain, aud, emails, missing };
}

function createCfAccess({ env = process.env, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  const config = accessConfig(env);
  if (!config) return null;
  const tunnelHosts = new Set();
  for (const name of ["MANA_TUNNEL_URL", "CLOUDFLARE_TUNNEL_URL"]) {
    try {
      if (env[name]) tunnelHosts.add(new URL(env[name]).hostname.toLowerCase());
    } catch {
      // not a URL
    }
  }
  let keys = new Map(); // kid -> KeyObject
  let fetchedAt = 0;
  let lastTry = 0;
  let inFlight = null;

  function refreshKeys() {
    if (inFlight) return inFlight;
    lastTry = now();
    inFlight = (async () => {
      try {
        const resp = await fetchImpl(`https://${config.domain}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10000) });
        if (!resp.ok) throw new Error(`answered ${resp.status}`);
        const body = await resp.json();
        const next = new Map();
        for (const jwk of body?.keys || []) {
          if (jwk?.kid && jwk.kty === "RSA") next.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: "jwk" }));
        }
        if (!next.size) throw new Error("no RSA keys in it");
        keys = next;
        fetchedAt = now();
      } catch (error) {
        console.warn(`[Mana] Couldn't read Cloudflare Access keys from ${config.domain} (#470): ${error.message}`);
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  function viaCloudflare(req) {
    const h = req.headers || {};
    if (h["cf-ray"] !== undefined || h["cf-connecting-ip"] !== undefined) return true;
    const host = String(h.host || "").toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
    return tunnelHosts.has(host);
  }

  // Why the token fails, or null when it's me. `kid` is set when only the key was unknown.
  function check(token) {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return { why: "no Cloudflare Access token" };
    let header;
    let payload;
    try {
      header = b64urlJson(parts[0]);
      payload = b64urlJson(parts[1]);
    } catch {
      return { why: "a malformed Cloudflare Access token" };
    }
    if (!header || typeof header !== "object" || !payload || typeof payload !== "object") {
      return { why: "a malformed Cloudflare Access token" };
    }
    if (header.alg !== "RS256") return { why: "a Cloudflare Access token that isn't RS256" };
    const key = keys.get(header.kid);
    if (!key) return { why: "a Cloudflare Access token signed by a key I don't know", kid: header.kid };
    let signed = false;
    try {
      signed = crypto.verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], "base64url"));
    } catch {
      return { why: "a Cloudflare Access token with a bad signature" };
    }
    if (!signed) return { why: "a Cloudflare Access token with a bad signature" };
    const t = now() / 1000;
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(config.aud)) return { why: "a Cloudflare Access token for another application" };
    if (payload.iss !== `https://${config.domain}`) return { why: "a Cloudflare Access token from another team" };
    if (typeof payload.exp !== "number" || payload.exp + SKEW_S < t) return { why: "an expired Cloudflare Access token" };
    if (typeof payload.nbf === "number" && payload.nbf - SKEW_S > t) return { why: "a Cloudflare Access token that isn't valid yet" };
    const email = String(payload.email || "").toLowerCase();
    if (!email || !config.emails.includes(email)) return { why: `a Cloudflare Access login that isn't one of mine (${email || "no email"})` };
    return null;
  }

  const stale = () => !keys.size || now() - fetchedAt > KEYS_TTL_MS;

  // Async, for HTTP: fetches the keys when needed. Null when allowed, else why not.
  async function blockReason(req) {
    if (!viaCloudflare(req)) return null;
    if (config.missing.length) return `Cloudflare Access check is half set up: set ${config.missing.join(", ")}`;
    if (stale()) await refreshKeys();
    const token = req.headers["cf-access-jwt-assertion"];
    let fail = check(token);
    if (fail?.kid && now() - lastTry > REFETCH_GAP_MS) {
      await refreshKeys(); // Cloudflare rotated its keys
      fail = check(token);
    }
    return fail ? `Request through Cloudflare blocked (#470): ${fail.why}.` : null;
  }

  // Sync, for WebSocket upgrades: the cached keys only (refreshed in the background).
  function blockReasonSync(req) {
    if (!viaCloudflare(req)) return null;
    try {
      if (config.missing.length) return `Cloudflare Access check is half set up: set ${config.missing.join(", ")}`;
      if (stale()) refreshKeys();
      const fail = check(req.headers["cf-access-jwt-assertion"]);
      if (fail?.kid && now() - lastTry > REFETCH_GAP_MS) refreshKeys();
      return fail ? `Request through Cloudflare blocked (#470): ${fail.why}.` : null;
    } catch {
      return "Request through Cloudflare blocked (#470): a malformed Cloudflare Access token.";
    }
  }

  if (!config.missing.length) refreshKeys(); // warm the cache so the first WebSocket isn't refused
  return { blockReason, blockReasonSync, refreshKeys, viaCloudflare, config };
}

module.exports = { accessConfig, createCfAccess, teamDomain };
