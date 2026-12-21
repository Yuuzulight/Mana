"use strict";

// Trust is provisioned by the operator outside experiment data. The benchmark
// never receives the private key. A plain Aether endpoint is measurement-only.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const root = () => path.join(require("node:os").homedir(), ".mana", "specializer");
function authority() {
  const { weightsSha256, backendSha256, publicKey } = JSON.parse(fs.readFileSync(path.join(root(), "supervisor.json")));
  for (const digest of [weightsSha256, backendSha256]) assert(/^[a-f0-9]{64}$/.test(digest), "INVALID_IDENTITY");
  const key = crypto.createPublicKey(publicKey);
  assert.equal(key.asymmetricKeyType, "ed25519");
  return { weightsSha256, backendSha256, publicKey };
}
function verifyIdentity(identity, trial, nonce, raw, signature) {
  assert.deepEqual(identity, authority());
  assert(/^[a-f0-9]{48}$/.test(nonce) && typeof raw === "string" && raw.length <= 65536);
  const bytes = JSON.stringify(["mana-health-v2", identity.weightsSha256, identity.backendSha256, trial, nonce, raw]);
  assert(crypto.verify(null, Buffer.from(bytes), identity.publicKey, Buffer.from(signature, "base64")), "UNTRUSTED_SERVER");
}
function historyPath(identity) {
  const id = crypto.createHash("sha256").update(JSON.stringify([identity.publicKey, identity.backendSha256, identity.weightsSha256])).digest("hex");
  return path.join(root(), "history", id + ".json");
}
// Archive only the operator's current pin, never an identity supplied by a run.
function rememberCurrent() {
  const identity = authority();
  const file = historyPath(identity);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(identity), { flag: "wx", mode: 0o600 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), identity);
  return identity;
}
function verifyExchange(record, identity, body, trial, historical = false) {
  if (historical && fs.existsSync(historyPath(identity))) {
    assert.deepEqual(identity, JSON.parse(fs.readFileSync(historyPath(identity))));
  } else assert.deepEqual(identity, authority());
  const { nonce, raw, signature } = record;
  assert.deepEqual(record, { nonce, raw, signature, body, trial });
  assert(/^[a-f0-9]{48}$/.test(nonce) && typeof raw === "string" && raw.length <= 65536);
  const bytes = JSON.stringify(["mana-numeric-v2", identity.weightsSha256, identity.backendSha256, trial, nonce, body, raw]);
  assert(crypto.verify(null, Buffer.from(bytes), identity.publicKey, Buffer.from(signature, "base64")), "UNTRUSTED_CAPTURE");
  const parsed = require("./specializer-live").parse(raw);
  if (parsed.error) throw new Error(parsed.error);
  return parsed.value;
}
function holdouts(suite, trial, reserve) {
  assert(/^[a-f0-9]{48}$/.test(trial));
  const ledger = path.join(root(), "used-holdouts");
  if (reserve) fs.mkdirSync(ledger, { recursive: true });
  const keys = [];
  for (const { group, body } of suite) {
    const normalize = v => v.normalize("NFKC").toLowerCase().replace(/\d+/g, "#").replace(/[^a-z#]/g, "");
    assert(normalize(group) && normalize(body));
    for (const key of [normalize(group), normalize(body)]) {
      keys.push(crypto.createHash("sha256").update(key).digest("hex"));
    }
  }
  assert.equal(new Set(keys).size, keys.length);
  const files = keys.sort().map(key => path.join(ledger, key));
  const commit = path.join(ledger, "batch-" + crypto.createHash("sha256").update(JSON.stringify(keys)).digest("hex"));
  if (!reserve) {
    for (const file of files) assert.equal(fs.readFileSync(file, "utf8"), trial);
    if (suite.some(t => t.coding)) assert.equal(fs.readFileSync(commit, "utf8"), trial);
    return;
  }
  const owned = [];
  try {
    for (const file of files) {
      fs.writeFileSync(file, trial, { flag: "wx" });
      owned.push(file);
    }
    // One atomic publication point for both families. A crash before commit
    // leaves conservative claims, never a usable partial reservation.
    if (suite.some(t => t.coding)) {
      const tmp = path.join(ledger, trial + ".pending");
      fs.writeFileSync(tmp, trial, { flag: "wx" });
      fs.linkSync(tmp, commit);
      try { fs.unlinkSync(tmp); } catch { /* committed */ }
    }
  } catch (error) {
    for (const file of owned) if (fs.readFileSync(file, "utf8") === trial) fs.unlinkSync(file);
    throw error;
  }
}
module.exports = { authority, rememberCurrent, verifyIdentity, verifyExchange, reserveHoldouts: (suite, trial) => holdouts(suite, trial, true),
  verifyHoldouts: (suite, trial) => holdouts(suite, trial, false) };
