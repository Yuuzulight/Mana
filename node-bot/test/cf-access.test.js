// #470: requests through Cloudflare need my Cloudflare Access login; local ones don't.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");

const { createCfAccess } = require("../cf-access");
const { createRequestGuard } = require("../request-guard");
const { checkRemoteExposure } = require("../doctor");

const TEAM = "yuuzu.cloudflareaccess.com";
const AUD = "aud-tag-123";
const ENV = { MANA_CF_ACCESS_TEAM: "yuuzu", MANA_CF_ACCESS_AUD: AUD, MANA_CF_ACCESS_EMAILS: "Me@Example.com", CLOUDFLARE_TUNNEL_URL: "https://mana.example.org" };
const NOW = 1_800_000_000_000;

function keypair(kid) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" } };
}

function sign(k, claims = {}, header = {}) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const t = NOW / 1000;
  const body = `${enc({ alg: "RS256", kid: k.kid, ...header })}.${enc({ aud: [AUD], iss: `https://${TEAM}`, email: "me@example.com", iat: t, nbf: t, exp: t + 3600, ...claims })}`;
  return `${body}.${crypto.sign("RSA-SHA256", Buffer.from(body), k.privateKey).toString("base64url")}`;
}

function setup(keys, env = ENV) {
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    return { ok: true, json: async () => ({ keys: keys.map((k) => k.jwk) }) };
  };
  return { access: createCfAccess({ env, fetchImpl, now: () => NOW }), fetched };
}

const viaTunnel = (token, extra = {}) => ({ headers: { host: "mana.example.org", "cf-ray": "abc", ...(token ? { "cf-access-jwt-assertion": token } : {}), ...extra } });

test("my login through the tunnel passes; local requests don't need one", async () => {
  const k = keypair("k1");
  const { access, fetched } = setup([k]);
  assert.equal(await access.blockReason(viaTunnel(sign(k))), null);
  assert.equal(await access.blockReason({ headers: { host: "127.0.0.1:5005" } }), null);
  assert.equal(fetched[0], `https://${TEAM}/cdn-cgi/access/certs`);
});

test("anything else through Cloudflare is refused", async () => {
  const k = keypair("k1");
  const other = keypair("k1"); // same kid, different key
  const { access } = setup([k]);
  const cases = {
    "no Cloudflare Access token": viaTunnel(null),
    "bad signature": viaTunnel(sign(other)),
    "isn't one of mine (someone@evil.com)": viaTunnel(sign(k, { email: "someone@evil.com" })),
    "another application": viaTunnel(sign(k, { aud: ["other-aud"] })),
    "another team": viaTunnel(sign(k, { iss: "https://evil.cloudflareaccess.com" })),
    expired: viaTunnel(sign(k, { exp: NOW / 1000 - 3600 })),
    "isn't RS256": viaTunnel(sign(k, {}, { alg: "HS256" })),
    // cloudflared rewriting Host to localhost still carries Cloudflare's headers
    "no Cloudflare Access token ": { headers: { host: "localhost:5005", "cf-connecting-ip": "1.2.3.4" } },
  };
  for (const [why, req] of Object.entries(cases)) {
    assert.ok(String(await access.blockReason(req)).includes(why.trim()), why);
  }
});

test("rotated keys are refetched; half a config refuses tunnel requests", async () => {
  const k1 = keypair("k1");
  const k2 = keypair("k2");
  let served = [k1];
  const fetchImpl = async () => ({ ok: true, json: async () => ({ keys: served.map((k) => k.jwk) }) });
  let now = NOW;
  const access = createCfAccess({ env: ENV, fetchImpl, now: () => now });
  assert.equal(await access.blockReason(viaTunnel(sign(k1))), null);
  served = [k2];
  now += 60_000;
  assert.equal(await access.blockReason(viaTunnel(sign(k2))), null);

  const half = createCfAccess({ env: { MANA_CF_ACCESS_TEAM: "yuuzu" }, fetchImpl });
  assert.match(await half.blockReason(viaTunnel(sign(k1))), /half set up: set MANA_CF_ACCESS_AUD, MANA_CF_ACCESS_EMAILS/);
  assert.equal(createCfAccess({ env: {} }), null, "off when none of it is set");
});

test("the request guard enforces it on HTTP and WebSocket upgrades", async () => {
  const k = keypair("k1");
  const { access } = setup([k]);
  await access.refreshKeys();
  const guard = createRequestGuard(ENV, { cfAccess: access });
  const run = (req) =>
    new Promise((resolve) => {
      const res = { status: (code) => ({ json: (body) => resolve({ code, body }) }) };
      guard.middleware({ method: "GET", path: "/mobile", ...req }, res, () => resolve({ code: "next" }));
    });
  assert.deepEqual(await run(viaTunnel(sign(k))), { code: "next" });
  const blocked = await run(viaTunnel(sign(k, { email: "x@evil.com" })));
  assert.equal(blocked.code, 403);
  assert.match(blocked.body.error, /isn't one of mine/);

  const ends = [];
  const socket = { end: (s) => ends.push(s) };
  assert.equal(guard.rejectUpgrade({ ...viaTunnel(null), url: "/ws/tray" }, socket), true);
  assert.match(ends[0], /403/);
});

test("Doctor says whether Mana checks the Access login", () => {
  const base = { CLOUDFLARE_TUNNEL_URL: "https://mana.example.org", MOBILE_PASSCODE_HASH: "h", MOBILE_SESSION_SECRET: "s" };
  assert.match(checkRemoteExposure(base).message, /doesn't check the Cloudflare Access login/);
  assert.match(checkRemoteExposure({ ...base, ...ENV }).message, /one of: me@example\.com/);
  const half = checkRemoteExposure({ ...base, MANA_CF_ACCESS_TEAM: "yuuzu" });
  assert.equal(half.status, "fail");
});

test("a null header/payload token is refused without throwing", async () => {
  const k = keypair("k1");
  const { access } = setup([k]);
  await access.refreshKeys();
  const guard = createRequestGuard(ENV, { cfAccess: access });
  const nullPart = Buffer.from("null").toString("base64url");
  const tok = `${nullPart}.${nullPart}.x`;

  assert.match(String(await access.blockReason(viaTunnel(tok))), /malformed/);
  assert.match(String(access.blockReasonSync(viaTunnel(tok))), /malformed/);

  const ends = [];
  const socket = { end: (s) => ends.push(s) };
  assert.equal(guard.rejectUpgrade({ ...viaTunnel(tok), url: "/ws/tray" }, socket), true);
  assert.match(ends[0], /403/);
});
