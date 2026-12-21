"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const os = require("node:os");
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
  // Aether serve needs sockets and a large mapped file. No host fallback.
  assert(fixture, "ISOLATED_AETHER_TRANSPORT_REQUIRED");
  if (process.connected) process.once("disconnect", () => process.exit(71));
  const helper = require("../tools/analysis-sandbox").HELPER_PATH;
  for (const name of [out, helper, fs.realpathSync.native(process.execPath), os.tmpdir()]) protectedPath(name);
  protectedPath(__dirname);
  const weights = path.join(out, "model.gguf");
  fs.writeFileSync(weights, JSON.stringify(["F P E1", "F R P E0"]), { flag: "wx" });
  const script = path.join(__dirname, "specializer-fixture.cjs");
  const files = [fs.realpathSync.native(process.execPath), weights, script];
  const lock = spawn(powershell, ["-NoProfile", "-NonInteractive", "-File", path.join(__dirname, "specializer-lock.ps1")],
    { windowsHide: true, env: { ...env, MANA_CAPTURE_FILES: JSON.stringify(files) }, stdio: ["pipe", "pipe", "ignore"] });
  const sentinel = net.createServer();
  let breached = false, child, closed, work;
  try {
    const lines = createInterface({ input: lock.stdout });
    const [ready] = await once(lines, "line", { signal: AbortSignal.timeout(10000) });
    assert.equal(ready, "LOCKED");
    sentinel.listen(0, "127.0.0.1");
    await once(sentinel, "listening");
    const connected = once(sentinel, "connection", { signal: AbortSignal.timeout(2000) });
    const control = net.connect(sentinel.address().port, "127.0.0.1");
    const [peer] = await connected;
    control.destroy();
    peer.destroy();
    sentinel.on("connection", socket => { socket.destroy(); breached = true; });
    work = path.join(os.tmpdir(), "Mana.Execution." + crypto.randomBytes(16).toString("hex"));
    fs.mkdirSync(work);
    const backend = path.join(work, "node.exe");
    for (const [i, target] of [backend, path.join(work, "model.gguf"), path.join(work, "fixture.cjs")].entries()) {
      fs.copyFileSync(files[i], target, fs.constants.COPYFILE_EXCL);
      // Windows preserves read-only attributes. Only the disposable copy
      // may be changed so the native helper can remove it on shutdown.
      fs.chmodSync(target, 0o600);
    }
    const backendSha256 = await fullHash(backend);
    const weightsSha256 = await fullHash(path.join(work, "model.gguf"));
    const scriptSha256 = await fullHash(path.join(work, "fixture.cjs"));
    const args = ["fixture.cjs", weights, String(sentinel.address().port), config.tree === true ? "tree" : "single"];
    fs.writeFileSync(path.join(work, "launch.json"), JSON.stringify({
      executable: backend, arguments: args, cwd: work, mode: "test", profile: "standard"
    }), { flag: "wx" });
    child = spawn(helper, ["--process", work], { detached: true, stdio: ["pipe", "pipe", "inherit"], windowsHide: true,
      env: { ...env, MANA_SANDBOX_PARENT_PID: String(process.pid) } });
    closed = once(child, "close");
    const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    async function read() {
      let timer;
      try {
        const line = await Promise.race([reader.next(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("PIPE_TIMEOUT")), 10000);
        })]);
        assert(!line.done && Buffer.byteLength(line.value) <= 65536);
        return line.value;
      } finally { clearTimeout(timer); }
    }
    const { pid, denied, descendant } = JSON.parse(await read());
    assert(["EACCES", "ETIMEDOUT"].includes(denied) && Number.isSafeInteger(pid) && pid > 0);
    const launch = { mode, backend, backendSha256, weights, weightsSha256, scriptSha256, pid, port: null,
      transport: "AppContainer-stdio", denied, helperPid: child.pid, args, ...(descendant ? { descendant } : {}) };
    const check = () => {
      assert(!breached && child.exitCode === null && child.signalCode === null && lock.exitCode === null && lock.signalCode === null);
    };
    async function exchange(route, body) {
      check();
      child.stdin.write(JSON.stringify({ route, body }) + "\n");
      const raw = await read();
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
      if (child) {
        child.stdin.end();
        const [code] = await closed;
        assert.equal(code, 0);
        assert(!fs.existsSync(work));
      }
    } finally {
      if (sentinel.listening) await new Promise(resolve => sentinel.close(resolve));
      lock.stdin.end("\n");
      if (lock.exitCode === null && lock.signalCode === null) await once(lock, "exit", { signal: AbortSignal.timeout(5000) });
    }
  }
}

function protectedPath(name) {
  assert(/^[A-Za-z]:\\/.test(name) && path.normalize(name) === name && !name.slice(2).includes(":"), "LOCAL_ABSOLUTE_PATH");
  for (let cur = name; path.dirname(cur) !== cur; cur = path.dirname(cur)) {
    assert(!fs.lstatSync(cur).isSymbolicLink(), "REDIRECTED_PATH");
  }
  assert.equal(fs.realpathSync.native(name).toLowerCase(), name.toLowerCase());
}
module.exports = { digest, verifyProbe, withBackend, protectedPath };
