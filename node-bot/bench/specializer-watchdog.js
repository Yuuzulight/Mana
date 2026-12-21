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
  const all = Object.values(interfaces).flat();
  assert(all.length && all.every(n => n.internal && (n.address === "::1" || n.address.startsWith("127."))));
}
function sample(starting, system = os) {
  const total = system.totalmem(), free = system.freemem();
  assert(Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(free) && free >= 0 && free <= total);
  const ramPercent = 100 * (total - free) / total;
  assert(starting ? ramPercent <= 67.67 : ramPercent < 78, "MEMORY_CUTOFF");
  return { at: Date.now(), ramPercent, free, total };
}
function guard(config, starting) {
  assert(config.runId === process.env.MANA_SUPERVISED_HANDOFF && path.isAbsolute(config.lease));
  validateLease(config, JSON.parse(fs.readFileSync(config.lease, "utf8")), Date.now(), os.networkInterfaces(), starting);
}
async function anchor({ pin, run, mode, out }) {
  assert(process.connected);
  process.once("disconnect", () => process.exit(71));
  const answer = once(process, "message", { signal: AbortSignal.timeout(10000) });
  process.send({ pin, run, mode, out });
  const [ack] = await answer;
  assert.deepEqual(ack, { accepted: pin });
  process.channel.unref();
}
async function watch(mode, dir, configFile, bridge = false) {
  assert(["review", "fixture"].includes(mode));
  assert(mode === "fixture", "ISOLATED_AETHER_TRANSPORT_REQUIRED");
  const out = path.resolve(dir);
  assert.equal(out, dir);
  require("./specializer-launch").protectedPath(path.dirname(out));
  assert(!process.env.NODE_OPTIONS && !process.env.NODE_PATH, "CLEAN_NODE_REQUIRED");
  const config = mode === "review" ? JSON.parse(fs.readFileSync(configFile, "utf8")) : {};
  const external = mode === "review";
  if (external) guard(config, true);
  const pinFile = external ? config.pinFile : out + ".pin";
  assert(path.isAbsolute(pinFile) && !fs.existsSync(pinFile) && !fs.existsSync(out));
  const relative = path.relative(out, pinFile);
  assert(relative.startsWith(".." + path.sep) || path.isAbsolute(relative));
  const args = [mode, out, ...(external ? [path.resolve(configFile)] : [])];
  const script = bridge ? "specializer-bridge.js" : "specializer-supervisor.js";
  const samples = out + ".resources.jsonl";
  fs.writeFileSync(samples, JSON.stringify(sample(true)) + "\n", { flag: "wx", mode: 0o600 });
  const child = fork(path.join(__dirname, script), bridge ? args : ["capture", ...args],
    { stdio: ["inherit", "inherit", "inherit", "ipc"], execArgv: [], windowsHide: true });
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
      fs.appendFileSync(samples, JSON.stringify(sample(false)) + "\n");
      assert(Date.now() - started < (external ? 3 * 3600000 : 180000));
      if (external) guard(config, false);
    } catch { stop(); }
  }, 250);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  child.on("message", record => {
    try {
      assert(!acknowledged && record.mode === mode && record.out === out);
      assert(/^[a-f0-9]{64}$/.test(record.pin) && /^[a-f0-9]{48}$/.test(record.run));
      if (external) {
        guard(config, false);
        assert.equal(record.run, config.runId);
      }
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
module.exports = { sample, validateLease, anchor, watch };
