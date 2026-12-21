"use strict";

// Single diagnostic capability. No evaluation modules, ledger or holdout data
// are distributed in the probe export. Only this parent has the signing key.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: sleep } = require("node:timers/promises");
const { protectedPath, digest, withBackend } = require("./specializer-launch");
const { backendPin, tiny } = require("./specializer-tiny");
const { model, diagnostic, checkTokens } = require("./specializer-digit");
const { sample, externalGuard, validateCpuLease } = require("./specializer-watchdog");
const hash = value => digest(JSON.stringify(value));
const policy = { domain: "mana-digit-seven-v1", model, backendPin, args: diagnostic(), requests: 1,
  setupMs: 90000, generationMs: 60000, cleanupMs: 15000, tickMs: 200, gapMs: 900, stdoutBytes: 32768 };
const probePin = hash(policy);
const guardPin = c => hash({ guardKey: c.guardKey, guardFile: c.guardFile, runId: c.runId });
const seal = () => require("./specializer-bundle").verify(undefined, undefined, true);
function preflight(c, mode) {
  assert(["probe", "probe-fixture", "probe-files"].includes(mode) && c.mode === mode && c.probePin === probePin);
  assert(!c.schedulePin && !c.codingFixture && c.guardPin === guardPin(c));
  assert(/^[0-9a-f]{48}$/.test(c.runId) && /^[0-9a-f]{64}$/.test(c.bundlePin));
  assert(process.env.MANA_PROBE_CONFIG_SHA256 === hash(c), "CONFIG_PIN");
  assert(c.backendSha256 === backendPin);
  protectedPath(c.backend);
  const binary = fs.lstatSync(c.backend);
  assert(binary.isFile() && binary.nlink === 1 && binary.size === 1406976);
  if (mode !== "probe-fixture") {
    assert((mode === "probe" ? process.env.MANA_PROBE_HANDOFF : process.env.MANA_HASH_HANDOFF) === c.runId && c.weightsSha256 === model.sha256);
    assert(path.basename(c.weights) === model.file && path.basename(path.dirname(c.weights)) === model.revision);
    protectedPath(c.weights);
    const file = fs.lstatSync(c.weights);
    assert(file.isFile() && file.nlink === 1 && file.size === model.bytes);
  } else assert(!c.weights && !c.weightsSha256);
}
function checkLaunch(mode, launch) {
  assert(launch.mode === mode && launch.args[3] === mode && launch.writeDenied === true && launch.port === null);
  assert(launch.transport === "AppContainer-stdio" && ["EACCES", "ETIMEDOUT"].includes(launch.denied));
  assert.equal(launch.backendSha256, backendPin);
  assert.equal(launch.weightsSha256, mode === "probe-fixture" ? digest(tiny()) : model.sha256);
  assert.equal(launch.scriptSha256, digest(fs.readFileSync(path.join(__dirname, "specializer-cpu.cjs"))));
}
async function worker(out, config) {
  assert(process.connected);
  preflight(config, config.mode);
  externalGuard(config, true)(true);
  const result = await withBackend(config.mode, out, config, async ({ launch, exchange }) => {
    const proceed = once(process, "message", { signal: AbortSignal.timeout(5000) });
    process.send({ launch });
    const [permission] = await proceed;
    assert.deepEqual(permission, { request: probePin });
    if (config.mode === "probe-files") return { hashOnly: true, requests: 0 };
    const start = performance.now();
    const response = JSON.parse(await exchange("generate", JSON.stringify(diagnostic())));
    return { ...response, args: diagnostic(), ms: performance.now() - start };
  });
  process.send({ result }, () => process.exit(0));
}
function validateSamples(c, samples, start, end) {
  assert(samples.length >= 2 && samples[0].at >= start && samples[0].at - start < policy.gapMs);
  let previous = start, last = -1;
  for (const [i, { at, ramPercent, lease }] of samples.entries()) {
    assert(at >= previous && at - previous < policy.gapMs);
    assert(Number.isFinite(ramPercent) && ramPercent >= 0 && (i ? ramPercent < 78 : ramPercent <= 67.67));
    assert(crypto.verify(null, Buffer.from(lease.payload), c.guardKey, Buffer.from(lease.signature, "base64")));
    const data = JSON.parse(lease.payload);
    validateCpuLease(c, data, at, i === 0);
    assert(data.issuedMs >= last);
    previous = at;
    last = data.issuedMs;
  }
  assert(end >= previous && end - previous < policy.gapMs);
}
async function capture(out, c) {
  assert(!process.env.NODE_PATH && !process.env.NODE_OPTIONS && path.resolve(out) === out && !/[. ]$/.test(out));
  protectedPath(path.dirname(out));
  assert(!path.basename(out).includes(":") && !fs.existsSync(out + ".pin"));
  assert.equal(c.bundlePin, seal());
  preflight(c, c.mode);
  fs.mkdirSync(out);
  const pair = crypto.generateKeyPairSync("ed25519");
  const key = pair.publicKey.export({ type: "spki", format: "pem" });
  const manifest = { domain: policy.domain, probePin, config: c, configPin: hash(c), key };
  const pin = hash(manifest);
  fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest), { flag: "wx" });
  const fd = fs.openSync(out + ".pin", "wx", 0o600);
  try { fs.writeFileSync(fd, pin); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  console.log("PROBE_PIN", pin);
  const samples = [], start = Date.now();
  let launch = null, result = null, requested = null, failure = null, timer, child, cleaned = false;
  const fail = reason => {
    failure ||= reason;
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
  };
  try {
    const guard = externalGuard(c, true);
    function tick() {
      const first = !samples.length;
      const lease = guard(first);
      const local = sample(first);
      const previous = samples.at(-1)?.at ?? start;
      assert(local.at >= previous && local.at - previous < policy.gapMs);
      samples.push({ ...local, lease });
      assert(requested ? local.at - requested < policy.generationMs + policy.cleanupMs : local.at - start < policy.setupMs);
    }
    tick();
    child = fork(__filename, ["worker", out], { windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
      execArgv: ["--no-global-search-paths"] });
    const exit = once(child, "exit");
    timer = setInterval(() => {
      if (failure) return;
      try { tick(); } catch { fail("GUARD_LOST"); }
    }, policy.tickMs);
    child.on("message", message => {
      if (failure) return;
      try {
        tick();
        if (message.launch) {
          assert(!launch && !requested);
          launch = message.launch;
          checkLaunch(c.mode, launch);
          requested = Date.now();
          console.log(c.mode === "probe-files" ? "FILES_VERIFIED" : "PROBE_STARTED");
          child.send({ request: probePin });
        } else {
          assert(launch && !result && message.result);
          result = message.result;
        }
      } catch { fail("PROTOCOL_OR_GUARD"); }
    });
    child.send(c);
    const [code] = await exit;
    clearInterval(timer);
    if (launch) {
      const work = path.dirname(launch.backend);
      for (let i = 0; i < 50 && fs.existsSync(work); i++) await sleep(100);
      cleaned = !fs.existsSync(work);
    }
    assert(code === 0 && cleaned && requested && result && !failure);
    tick();
    if (c.mode === "probe-files") assert.deepEqual(result, { hashOnly: true, requests: 0 });
    else checkTokens(result, true);
    validateSamples(c, samples, start, Date.now());
  } catch {
    fail(!child ? "LEASE_DENIED" : result ? "DIAGNOSTIC_FAILED" : "ABORTED");
  } finally { clearInterval(timer); }
  const end = Date.now();
  const payload = JSON.stringify({ pin, start, requested, end, launch, result, cleaned, samples, failure, passed: !failure });
  const signature = crypto.sign(null, Buffer.from(payload), pair.privateKey).toString("base64");
  fs.writeFileSync(path.join(out, "closed"), JSON.stringify({ payload, signature }), { flag: "wx" });
  return { pin, passed: !failure, failure };
}
function verify(out, pin) {
  protectedPath(out);
  const raw = fs.readFileSync(path.join(out, "manifest.json"));
  assert.equal(digest(raw), pin);
  const { domain, key, config: c, configPin, probePin: bound } = JSON.parse(raw);
  assert(domain === policy.domain && bound === probePin && hash(c) === configPin);
  assert(c.probePin === probePin && c.guardPin === guardPin(c) && ["probe", "probe-fixture", "probe-files"].includes(c.mode));
  assert.equal(crypto.createPublicKey(key).asymmetricKeyType, "ed25519");
  const marker = fs.readFileSync(path.join(out, "closed"), "utf8");
  const { payload, signature } = JSON.parse(marker);
  assert.equal(marker, JSON.stringify({ payload, signature }));
  assert(crypto.verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64")));
  const row = JSON.parse(payload);
  assert(row.pin === pin && row.passed === (row.failure === null));
  if (row.passed) {
    assert(row.cleaned && row.start <= row.requested && row.requested - row.start < policy.setupMs);
    assert(row.end >= row.requested && row.end - row.requested < policy.generationMs + policy.cleanupMs);
    validateSamples(c, row.samples, row.start, row.end);
    checkLaunch(c.mode, row.launch);
    if (c.mode === "probe-files") assert.deepEqual(row.result, { hashOnly: true, requests: 0 });
    else checkTokens(row.result, true);
  }
  return { mode: c.mode, runId: c.runId, bundlePin: c.bundlePin, configPin, passed: row.passed,
    failure: row.failure, cleaned: row.cleaned, samples: row.samples.length };
}
if (require.main === module) {
  const [command, out, file] = process.argv.slice(2);
  Promise.resolve().then(async () => {
    if (command === "worker" && process.connected) return worker(out, (await once(process, "message"))[0]);
    if (command === "describe") return console.log(JSON.stringify({ probePin, policy, bundlePin: seal() }));
    if (command === "verify") return console.log(JSON.stringify(verify(out, file)));
    assert(command === "capture" || command === "pin-config");
    const source = command === "capture" ? file : out;
    protectedPath(source);
    assert(fs.statSync(source).size <= 8192);
    const config = JSON.parse(fs.readFileSync(source));
    if (command === "pin-config") return console.log(JSON.stringify({ configPin: hash(config), guardPin: guardPin(config) }));
    const status = await capture(out, config);
    console.log(JSON.stringify(status));
    if (!status.passed) process.exitCode = 1;
  }).catch(() => { console.error("PROBE_REJECTED"); process.exitCode = 1; });
}
module.exports = { verify, preflight, probePin, guardPin };
