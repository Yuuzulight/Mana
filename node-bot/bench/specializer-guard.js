"use strict";

// Run independently of the evaluator. Only public verification material and
// signed measurements cross the process boundary. No inference or GPU context.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const { protectedPath } = require("./specializer-launch");
const { sample } = require("./specializer-watchdog");

function parseGpu(info, jobs) {
  const match = /^GPU-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}), NVIDIA GeForce RTX 5080, (\d+), (\d+)$/.exec(info.trim());
  assert(match && Number(match[2]) <= 16384 && Number(match[3]) <= 100, "GPU_TELEMETRY");
  const uuid = "GPU-" + match[1];
  const pids = new Set();
  const rows = jobs.trim().split(/\r?\n/);
  assert.equal(rows.shift(), "gpu_uuid, pid", "GPU_CLIENTS");
  for (const line of rows) {
    const fields = line.split(", ");
    assert(fields.length === 2 && fields[0] === uuid && /^[1-9]\d*$/.test(fields[1]), "GPU_CLIENTS");
    pids.add(fields[1]);
  }
  return { device: "RTX 5080", uuid, freeGpuMiB: Number(match[2]), gpuPercent: Number(match[3]), competingJobs: pids.size };
}

function gaming(csv, watched) {
  assert(watched.length > 0);
  const processes = csv.trim().split(/\r?\n/).map(line => {
    const m = /^"([^"]+)","(\d+)","[^"]*","\d+","[^"]+"$/.exec(line);
    assert(m, "INCOMPLETE_PROCESS_LIST");
    return m[1].toLowerCase();
  });
  assert(processes.includes("node.exe") && processes.includes("system"), "MISSING_PROCESS_LIST");
  return watched.some(name => processes.includes(name.toLowerCase()));
}

function games(file) {
  protectedPath(file);
  assert(fs.statSync(file).size <= 65536);
  const custom = JSON.parse(fs.readFileSync(file));
  assert(custom && typeof custom === "object" && !Array.isArray(custom));
  const names = require("../game-wikis").loadGameWikis(path.join(__dirname, "specializer-no-overrides.json")).processes;
  for (const game of Object.values(custom)) {
    assert(Array.isArray(game.processes) && game.processes.length);
    for (const name of game.processes) {
      assert(typeof name === "string" && /^[^"\\/\r\n]+\.exe$/i.test(name));
      names.push(name);
    }
  }
  return [...names, "LeagueClient.exe"];
}

async function query(exe, args) {
  const file = path.join(process.env.SystemRoot, "System32", exe);
  protectedPath(file);
  const { stdout, stderr } = await promisify(execFile)(file, args, {
    timeout: 700, windowsHide: true, encoding: "utf8", maxBuffer: 1024 * 1024,
  });
  assert(!stderr.trim());
  return stdout;
}

function cpuDelta(first, last) {
  const total = last.totalMs - first.totalMs;
  const idle = last.idleMs - first.idleMs;
  assert(total > 0 && idle >= 0 && idle <= total && last.at >= first.at && last.at - first.at < 1000);
  return 100 * (total - idle) / total;
}

async function liveRegistry() {
  const exe = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const script = path.join(__dirname, "specializer-processes.ps1");
  protectedPath(exe);
  protectedPath(script);
  const child = require("node:child_process").spawn(exe, ["-NoProfile", "-NonInteractive", "-File", script],
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const lines = require("node:readline").createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function read(ms) {
    let timer;
    try {
      const line = await Promise.race([lines.next(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("PROCESS_TIMEOUT")), ms);
      })]);
      assert(!line.done && line.value.length < 1024 * 1024);
      return line.value;
    } catch (err) { child.kill(); throw err; }
    finally { clearTimeout(timer); }
  }
  assert.equal(await read(5000), "READY");
  return {
    close: () => child.stdin.end(),
    async check(watched) {
      child.stdin.write("sample\n");
      const names = JSON.parse(await read(500));
      assert(Array.isArray(names) && names.every(n => typeof n === "string" && n.length > 4));
      const seen = new Set(names.map(n => n.toLowerCase()));
      assert(seen.has("node.exe") && seen.has("system.exe"));
      return watched.some(n => seen.has(n.toLowerCase()));
    }
  };
}

async function measureCpu(gameFile, registry) {
  const first = sample(false);
  const watched = games(gameFile);
  if (registry) await delay(80);
  const gameplay = registry ? await registry.check(watched) :
    gaming(await query("tasklist.exe", ["/fo", "csv", "/nh"]), watched);
  const last = sample(false);
  return { issuedMs: first.at, gameplay, cpuPercent: cpuDelta(first, last),
    ramPercent: Math.max(first.ramPercent, last.ramPercent) };
}
function cpuDecision(reading, grant, now) {
  const { runId, expiresMs, cpuCeiling, bundlePin, schedulePin } = grant;
  const probe = ["probe", "probe-fixture", "probe-files"].includes(grant.scope);
  const stop = (!probe && grant.scope !== "coding-cpu") || grant.release !== true || grant.stop !== false ||
    grant.isolation !== "AppContainer-stdio" || !Number.isSafeInteger(expiresMs) || now >= expiresMs ||
    expiresMs - now > 1200000 || !Number.isFinite(cpuCeiling) || cpuCeiling <= 0 || cpuCeiling > 100 ||
    !Number.isSafeInteger(reading.issuedMs) || now < reading.issuedMs || now - reading.issuedMs >= 1000 ||
    reading.gameplay !== false || !Number.isFinite(reading.cpuPercent) || reading.cpuPercent < 0 ||
    reading.cpuPercent >= cpuCeiling || !Number.isFinite(reading.ramPercent) || reading.ramPercent < 0 ||
    reading.ramPercent >= 78 || ![bundlePin, probe ? grant.probePin : schedulePin].every(pin => /^[a-f0-9]{64}$/.test(pin));
  return { ...reading, domain: probe ? "mana-" + grant.scope + "-cpu-v1" : "mana-coding-cpu-v1", runId, expiresMs, cpuCeiling, bundlePin,
    ...(probe ? { probePin: grant.probePin } : { schedulePin }),
    isolation: grant.isolation, release: grant.release, stop };
}
async function measure(gameFile) {
  const first = sample(false);
  const watched = games(gameFile);
  const gpu = args => query("nvidia-smi.exe", [args, "--format=csv,noheader,nounits"]);
  const info = await gpu("--query-gpu=uuid,name,memory.free,utilization.gpu");
  const clients = await query("nvidia-smi.exe", ["--query-compute-apps=gpu_uuid,pid", "--format=csv,nounits"]);
  const listing = await query("tasklist.exe", ["/fo", "csv", "/nh"]);
  const last = sample(false);
  return { issuedMs: first.at, ...parseGpu(info, clients), gameplay: gaming(listing, watched),
    ramPercent: Math.max(first.ramPercent, last.ramPercent), cpuPercent: cpuDelta(first, last) };
}

function decide(reading, grant, starting, now) {
  assert(/^[0-9a-f]{48}$/.test(grant.runId));
  const exclusive = grant.exclusive === true && grant.deviceUuid === reading.uuid && reading.competingJobs === 0;
  const offline = grant.isolation === "AppContainer-stdio";
  const stop = !exclusive || !offline || reading.gameplay !== false || grant.stop !== false ||
    !Number.isSafeInteger(grant.expiresMs) || grant.expiresMs <= now || grant.expiresMs - now > 180000 ||
    !Number.isFinite(reading.cpuPercent) || reading.cpuPercent < 0 || reading.cpuPercent > 100 ||
    !Number.isFinite(reading.gpuPercent) || reading.gpuPercent < 0 || reading.gpuPercent > 100 ||
    !Number.isSafeInteger(reading.issuedMs) || now < reading.issuedMs || now - reading.issuedMs >= 1000 ||
    !(reading.freeGpuMiB >= (starting ? 5350 : 1280)) || !(reading.ramPercent >= 0 &&
      (starting ? reading.ramPercent <= 67.67 : reading.ramPercent < 78));
  return { ...reading, domain: "mana-resource-v1", runId: grant.runId, exclusive, offline, stop };
}

async function produce(out, gameFile, grantFile) {
  assert(process.platform === "win32" && path.isAbsolute(out) && path.resolve(out) === out);
  protectedPath(path.dirname(out));
  assert(!path.basename(out).includes(":") && !/[. ]$/.test(out));
  fs.mkdirSync(out);
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const guardKey = publicKey.export({ type: "spki", format: "pem" });
  const guardFile = path.join(out, "lease.json");
  function readGrant() {
    protectedPath(grantFile);
    assert(fs.statSync(grantFile).size <= 4096);
    return JSON.parse(fs.readFileSync(grantFile));
  }
  const initial = grantFile ? readGrant() : { runId: crypto.randomBytes(24).toString("hex") };
  const { runId } = initial;
  const cpu = ["coding-cpu", "probe", "probe-fixture", "probe-files"].includes(initial.scope);
  assert(/^[0-9a-f]{48}$/.test(runId));
  const pin = { guardKey, guardFile, runId };
  fs.writeFileSync(path.join(out, "public.json"), JSON.stringify(pin), { flag: "wx" });
  console.log("GUARD_PIN", crypto.createHash("sha256").update(JSON.stringify(pin)).digest("hex"));
  const start = Date.now();
  let starting = true;
  const registry = cpu ? await liveRegistry() : null;
  try {
    do {
      const reading = await (cpu ? measureCpu(gameFile, registry) : measure(gameFile));
      let grant = { runId };
      if (grantFile) {
        grant = readGrant();
        assert.equal(grant.runId, runId);
      }
      if (cpu) {
        for (const key of ["scope", "expiresMs", "bundlePin", "schedulePin", "probePin", "cpuCeiling"]) assert.equal(grant[key], initial[key]);
      }
      const row = cpu ? cpuDecision(reading, grant, Date.now()) : decide(reading, grant, starting, Date.now());
      const payload = JSON.stringify(row);
      const signed = JSON.stringify({ payload, signature: crypto.sign(null, Buffer.from(payload), privateKey).toString("base64") });
      const tmp = guardFile + ".new";
      fs.writeFileSync(tmp, signed, { flag: "wx" });
      fs.renameSync(tmp, guardFile);
      fs.appendFileSync(path.join(out, "samples.jsonl"), signed + "\n");
      if (row.stop) {
        console.log("BLOCKED", payload);
        if (grantFile) process.exitCode = 1;
        return;
      }
      starting = false;
      await delay(200);
    } while (Date.now() - start < (cpu ? 1200000 : 180000));
  } finally { registry?.close(); }
}
if (require.main === module) produce(...process.argv.slice(2)).catch(e => {
  console.error("TELEMETRY_UNAVAILABLE", /^[A-Z_]+$/.test(e.message) ? e.message : "INVALID_INPUT");
  process.exitCode = 1;
});
module.exports = { parseGpu, gaming, cpuDelta, decide, measure, cpuDecision, measureCpu };
