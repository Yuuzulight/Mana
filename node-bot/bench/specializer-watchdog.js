"use strict";

// Independent parent. A real run additionally needs a trusted, external lease
// and a network-isolated host. This process never starts a GPU monitor itself.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fork } = require("node:child_process");
const { once } = require("node:events");

function validateLease(config, lease, now, interfaces, starting) {
  assert(/^[a-f0-9]{48}$/.test(config.runId) && lease.runId === config.runId);
  assert(Number.isSafeInteger(lease.issuedMs) && now >= lease.issuedMs && now - lease.issuedMs < 1000);
  assert(lease.offline === true && lease.exclusive === true && lease.gameplay === false && lease.stop === false);
  assert(Number.isFinite(lease.ramPercent) && lease.ramPercent >= 0 &&
    (starting ? lease.ramPercent <= 67.67 : lease.ramPercent < 78));
  assert(Number.isFinite(lease.freeGpuMiB) && lease.freeGpuMiB >= (starting ? 5350 : 1280));
  if (interfaces === null) return;
  const all = Object.values(interfaces).flat();
  assert(all.length && all.every(n => n.internal && (n.address === "::1" || n.address.startsWith("127."))));
}
function validateCpuLease(config, lease, now, starting) {
  assert(lease.runId === config.runId && lease.release === true && lease.bundlePin === config.bundlePin);
  if (config.probePin) {
    assert(["probe", "probe-fixture", "probe-files"].includes(config.mode) && !config.schedulePin);
    assert(lease.domain === "mana-" + config.mode + "-cpu-v1" && lease.probePin === config.probePin && !lease.schedulePin);
  } else assert(lease.domain === "mana-coding-cpu-v1" && lease.schedulePin === config.schedulePin);
  assert(lease.isolation === "AppContainer-stdio" && lease.gameplay === false && lease.stop === false);
  assert(Number.isSafeInteger(lease.issuedMs) && now >= lease.issuedMs && now - lease.issuedMs < 1000);
  assert(Number.isSafeInteger(lease.expiresMs) && now < lease.expiresMs && lease.expiresMs - now <= 1200000);
  assert(Number.isFinite(lease.cpuCeiling) && lease.cpuCeiling > 0 && lease.cpuCeiling <= 100);
  assert(Number.isFinite(lease.cpuPercent) && lease.cpuPercent >= 0 && lease.cpuPercent < lease.cpuCeiling);
  assert(Number.isFinite(lease.ramPercent) && lease.ramPercent >= 0 &&
    (starting ? lease.ramPercent <= 67.67 : lease.ramPercent < 78));
}
// Accept a single operator-pinned signer for an individual run. The producer
// must atomically replace the file. Missing heartbeats fail closed.
function externalGuard(config, coding = false) {
  const crypto = require("node:crypto");
  const { protectedPath } = require("./specializer-launch");
  const key = crypto.createPublicKey(config.guardKey);
  assert.equal(key.asymmetricKeyType, "ed25519");
  assert(/^[a-f0-9]{48}$/.test(config.runId));
  let last = -1, previous;
  return (starting, now = Date.now()) => {
    protectedPath(config.guardFile);
    assert(fs.statSync(config.guardFile).size <= 8192);
    const { payload, signature } = JSON.parse(fs.readFileSync(config.guardFile));
    assert(crypto.verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64")), "UNTRUSTED_GUARD");
    const lease = JSON.parse(payload);
    if (coding) {
      validateCpuLease(config, lease, now, starting);
      assert(lease.issuedMs > last || (lease.issuedMs === last && payload === previous));
      last = lease.issuedMs;
      previous = payload;
      return { payload, signature };
    }
    assert(lease.domain === "mana-resource-v1" && lease.device === "RTX 5080" && lease.competingJobs === 0);
    assert(/^GPU-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(lease.uuid));
    for (const percent of [lease.cpuPercent, lease.gpuPercent]) assert(Number.isFinite(percent) && percent >= 0 && percent <= 100);
    assert(Number.isSafeInteger(lease.freeGpuMiB) && lease.freeGpuMiB <= 16384);
    assert(lease.issuedMs > last || (lease.issuedMs === last && payload === previous));
    // The CPU process is confined by AppContainer, independently of the host NICs.
    validateLease(config, lease, now, null, starting);
    last = lease.issuedMs;
    previous = payload;
    return lease;
  };
}
function sample(starting, system = os) {
  const total = system.totalmem(), free = system.freemem();
  assert(Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(free) && free >= 0 && free <= total);
  const ramPercent = 100 * (total - free) / total;
  assert(starting ? ramPercent <= 67.67 : ramPercent < 78, "MEMORY_CUTOFF");
  const cpus = os.cpus();
  const idleMs = cpus.reduce((n, cpu) => n + cpu.times.idle, 0);
  const totalMs = cpus.reduce((n, cpu) => n + Object.values(cpu.times).reduce((a, b) => a + b, 0), 0);
  assert(cpus.length && Number.isFinite(totalMs) && totalMs > 0 && idleMs >= 0 && idleMs <= totalMs);
  return { at: Date.now(), ramPercent, free, total, idleMs, totalMs };
}
async function anchor({ pin, run, mode, out }) {
  assert(process.connected);

  const answer = once(process, "message", { signal: AbortSignal.timeout(10000) });
  process.send({ pin, run, mode, out });
  const [ack] = await answer;
  assert.deepEqual(ack, { accepted: pin });
  process.channel.unref();
}
async function watch(mode, dir, configFile, bridge = false) {
  assert(["review", "fixture", "cpu", "coding", "coding-fixture"].includes(mode));
  assert(mode === "fixture" || (["cpu", "coding", "coding-fixture"].includes(mode) && !bridge), "ISOLATED_AETHER_TRANSPORT_REQUIRED");
  const out = path.resolve(dir);
  assert.equal(out, dir);
  require("./specializer-launch").protectedPath(path.dirname(out));
  assert(!path.basename(out).includes(":") && !/[. ]$/.test(out));
  assert(!process.env.NODE_OPTIONS && !process.env.NODE_PATH, "CLEAN_NODE_REQUIRED");
  let guard, config;
  if (mode === "cpu" || mode === "coding") {
    require("./specializer-launch").protectedPath(configFile);
    assert(fs.statSync(configFile).size <= 8192);
    config = JSON.parse(fs.readFileSync(configFile));
    if (mode === "coding") require("./specializer-capture").preflight(config);
    if (["guardKey", "guardFile", "runId"].some(k => Object.hasOwn(config, k))) guard = externalGuard(config, mode === "coding");
  } else assert(!configFile);
  const pinFile = out + ".pin";
  assert(path.isAbsolute(pinFile) && !fs.existsSync(pinFile) && !fs.existsSync(out));
  const relative = path.relative(out, pinFile);
  assert(relative.startsWith(".." + path.sep) || path.isAbsolute(relative));
  const args = [mode, out, ...(configFile ? [configFile] : [])];
  const script = bridge ? "specializer-bridge.js" : "specializer-supervisor.js";
  const samples = out + ".resources.jsonl";
  const read = starting => ({ ...sample(starting), ...(guard ? { lease: guard(starting) } : {}) });
  fs.writeFileSync(samples, JSON.stringify(read(true)) + "\n", { flag: "wx", mode: 0o600 });
  const child = fork(path.join(__dirname, script), bridge ? args : ["capture", ...args],
    { stdio: ["inherit", "inherit", "inherit", "ipc"], execArgv: ["--no-global-search-paths"], windowsHide: true });
  const started = Date.now();
  let acknowledged = false, stopped = false;
  const stop = () => {
    if (stopped || child.exitCode !== null || child.signalCode !== null) return;
    stopped = true;
    // Target our own process handle. The native helper watches its owner's
    // kernel handle and drains the job even when the owner is killed.
    child.kill();
  };
  const timer = setInterval(() => {
    try {
      fs.appendFileSync(samples, JSON.stringify(read(false)) + "\n");
      assert(Date.now() - started < (mode.startsWith("coding") ? require("./specializer-capture").limits.totalMs : 180000));
    } catch { stop(); }
  }, 250);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  child.on("message", record => {
    try {
      assert(!acknowledged && record.mode === mode && record.out === out);
      assert(/^[a-f0-9]{64}$/.test(record.pin) && /^[a-f0-9]{48}$/.test(record.run));
      read(false);
      if (guard) assert.equal(record.run, config.runId);
      const fd = fs.openSync(pinFile, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ ...record, anchoredMs: Date.now() }) + "\n");
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      acknowledged = true;
      console.log(bridge ? "BRIDGE_PIN" : "SUPERVISOR_PIN", record.pin);
      child.send({ accepted: record.pin });
    } catch { stop(); }
  });
  try {
    const [code] = await once(child, "exit");
    assert(acknowledged && !stopped && code === 0);
  } finally {
    clearInterval(timer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
module.exports = { validateCpuLease, externalGuard, sample, validateLease, anchor, watch };
