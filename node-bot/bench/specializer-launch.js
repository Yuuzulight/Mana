"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const { createInterface } = require("node:readline");

const digest = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const system = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
const powershell = path.join(system, "WindowsPowerShell/v1.0/powershell.exe");
const env = Object.fromEntries(["SystemRoot", "WINDIR", "PATH", "TEMP", "TMP", "ComSpec"].map(k => [k, process.env[k]]));

async function fullHash(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
  return hash.digest("hex");
}

function owner(port) {
  const table = execFileSync(path.join(system, "netstat.exe"), ["-ano", "-p", "TCP"],
    { encoding: "utf8", windowsHide: true, timeout: 5000 });
  const rows = table.split(/\r?\n/).map(s => s.trim().split(/\s+/)).filter(r =>
    r[1] === "127.0.0.1:" + port && r[2] === "0.0.0.0:0");
  assert(rows.length <= 1);
  return rows.length ? Number(rows[0][4]) : null;
}

function request(port, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: route, agent: false,
      method: body ? "POST" : "GET", signal: AbortSignal.timeout(body ? 540000 : 5000),
      headers: body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {} }, res => {
      const chunks = [];
      let length = 0;
      res.on("error", reject);
      res.on("data", chunk => {
        length += chunk.length;
        if (length > 65536) res.destroy(new Error("OVERSIZE"));
        else chunks.push(chunk);
      });
      res.on("end", () => {
        if (!res.complete || res.statusCode !== 200) return reject(new Error("BAD_HTTP"));
        try { resolve(new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks))); }
        catch { reject(new Error("INVALID_UTF8")); }
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

function verifyProbe(reads, launch) {
  const [health, props, models] = reads.map(raw => JSON.parse(raw));
  const model = "model.gguf";
  const fixture = launch.mode === "fixture";
  assert(health.status === "ok" && health.model_loaded === true && health.model === model);
  assert.equal(health.device, fixture ? "CPU fixture" : "NVIDIA GeForce RTX 5080 (sm_120)");
  assert(props.model_alias === model && props.model_path === launch.weights &&
    props.default_generation_settings.n_ctx === 4096 && props.total_slots === 1);
  assert.deepEqual(models.data.filter(m => m.loaded).map(m => [m.id, m.owned_by]),
    [[model, fixture ? "fixture" : "aether"]]);
}

async function withBackend(mode, out, config, fn) {
  assert.equal(process.platform, "win32");
  const fixture = mode === "fixture";
  assert(fixture || (mode === "review" && process.env.MANA_SUPERVISED_HANDOFF === config.runId &&
    /^[0-9a-f]{48}$/.test(config.runId)), "EXTERNAL_GUARD_REQUIRED");
  if (fixture) fs.writeFileSync(path.join(out, "model.gguf"), JSON.stringify(["F P E1", "F R P E0"]), { flag: "wx" });
  const backend = fs.realpathSync(fixture ? process.execPath : config.backend);
  const weights = fs.realpathSync(fixture ? path.join(out, "model.gguf") : config.weights);
  assert.equal(path.basename(weights), "model.gguf");
  const script = path.join(__dirname, "specializer-fixture.cjs");
  const files = [backend, weights, ...(fixture ? [script] : [])];
  assert(files.every(f => fs.statSync(f).isFile()));
  const lock = spawn(powershell, ["-NoProfile", "-NonInteractive", "-File", path.join(__dirname, "specializer-lock.ps1")],
    { windowsHide: true, env: { ...env, MANA_CAPTURE_FILES: JSON.stringify(files) }, stdio: ["pipe", "pipe", "ignore"] });
  let child, port;
  try {
    const lines = createInterface({ input: lock.stdout });
    const [ready] = await once(lines, "line", { signal: AbortSignal.timeout(10000) });
    assert.equal(ready, "LOCKED");
    const backendSha256 = await fullHash(backend);
    const weightsSha256 = await fullHash(weights);
    if (!fixture) {
      assert.equal(backendSha256, config.backendSha256);
      assert.equal(weightsSha256, config.weightsSha256);
    }
    port = crypto.randomInt(30000, 48000);
    assert.equal(owner(port), null);
    const args = fixture ? [script, weights, String(port)] : ["serve", "--model", weights, "--host", "127.0.0.1",
      "--port", String(port), "--device", "cuda", "--ctx", "4096", "--threads", "2",
      "--vram-budget-mb", "3328", "--ram-budget-mb", "1", "--no-prefix-cache"];
    child = spawn(backend, args, { cwd: out, windowsHide: true, env, stdio: "ignore" });
    await once(child, "spawn");
    const running = () => {
      assert(lock.exitCode === null && lock.signalCode === null && child.exitCode === null && child.signalCode === null);
    };
    const start = Date.now();
    while (!owner(port)) {
      running();
      assert(Date.now() - start < 90000);
      await delay(300);
    }
    const image = execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command",
      "(Get-Process -Id " + child.pid + ").Path"], { encoding: "utf8", windowsHide: true, timeout: 10000 }).trim();
    assert.equal(fs.realpathSync(image).toLowerCase(), backend.toLowerCase());
    const launch = { mode, backend, backendSha256, weights, weightsSha256, pid: child.pid, port, args,
      ...(fixture ? { scriptSha256: await fullHash(script) } : {}) };
    const check = () => { running(); assert.equal(owner(port), child.pid, "LISTENER_CHANGED"); };
    async function exchange(route, body) {
      check();
      const raw = await request(port, route, body);
      check();
      return raw;
    }
    async function probe() {
      const reads = [];
      for (const route of ["/health", "/props", "/v1/models"]) reads.push(await exchange(route));
      verifyProbe(reads, launch);
      return reads;
    }
    await probe();
    const result = await fn({ launch, exchange, probe, check });
    check();
    return result;
  } finally {
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, "exit", { signal: AbortSignal.timeout(15000) });
        child.kill();
        await stopped;
      }
      if (child?.pid) assert.equal(owner(port), null, "LISTENER_REMAINS");
    } finally {
      lock.stdin.end("\n");
      if (lock.exitCode === null && lock.signalCode === null) await once(lock, "exit", { signal: AbortSignal.timeout(5000) });
    }
  }
}
module.exports = { digest, verifyProbe, withBackend };
