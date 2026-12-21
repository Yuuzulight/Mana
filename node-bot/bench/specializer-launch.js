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
  const coding = mode === "coding";
  const digit = ["probe", "probe-fixture", "probe-files"].includes(mode);
  const trained = coding || mode === "probe" || mode === "probe-files";
  const cpu = mode === "cpu" || coding || digit;
  if (digit) {
    assert(process.connected);
    require("./specializer-probe").preflight(config, mode);
  }
  if (coding) {
    assert(process.connected);
    require("./specializer-capture").preflight(config);
  }
  assert(fixture || cpu || (mode === "review" && process.env.MANA_SUPERVISED_HANDOFF === config.runId &&
    /^[0-9a-f]{48}$/.test(config.runId)), "EXTERNAL_GUARD_REQUIRED");
  // Aether serve needs sockets and a large mapped file. No host fallback.
  assert(fixture || cpu, "ISOLATED_AETHER_TRANSPORT_REQUIRED");
  if (process.connected) process.once("disconnect", () => process.exit(71));
  const helper = require("../tools/analysis-sandbox").HELPER_PATH;
  for (const name of [out, helper, fs.realpathSync.native(process.execPath), os.tmpdir()]) protectedPath(name);
  protectedPath(__dirname);
  const weights = trained ? config.weights : path.join(out, "model.gguf");
  const { tiny, backendPin } = require("./specializer-tiny");
  if (cpu) {
    protectedPath(config.backend);
    assert(fs.statSync(config.backend).nlink === 1 && fs.statSync(config.backend).size === 1406976 && await fullHash(config.backend) === backendPin, "UNREVIEWED_BACKEND");
  }
  if (!trained) fs.writeFileSync(weights, cpu ? tiny() : JSON.stringify(["F P E1", "F R P E0"]), { flag: "wx" });
  const script = path.join(__dirname, cpu ? "specializer-cpu.cjs" : "specializer-fixture.cjs");
  const files = [fs.realpathSync.native(process.execPath), weights, script];
  if (cpu) files.push(config.backend, path.join(__dirname, "specializer-tiny.js"));
  const lockFiles = files => spawn(powershell, ["-NoProfile", "-NonInteractive", "-File", path.join(__dirname, "specializer-lock.ps1")],
    { windowsHide: true, env: { ...env, MANA_CAPTURE_FILES: JSON.stringify(files) }, stdio: ["pipe", "pipe", "ignore"] });
  const lock = lockFiles(files);
  const sentinel = net.createServer();
  let breached = false, child, closed, work, staged;
  async function unlock(handle) {
    handle.stdin.end("\n");
    if (handle.exitCode === null && handle.signalCode === null) await once(handle, "exit", { signal: AbortSignal.timeout(5000) });
    assert.equal(handle.exitCode, 0);
  }
  try {
    const lines = createInterface({ input: lock.stdout });
    const [ready] = await once(lines, "line", { signal: AbortSignal.timeout(10000) });
    assert.equal(ready, "LOCKED");
    if (cpu) {
      for (const file of [weights, config.backend]) {
        protectedPath(file);
        assert(fs.statSync(file).isFile() && fs.statSync(file).nlink === 1);
      }
      assert.equal(await fullHash(config.backend), backendPin);
    }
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
    const targets = [backend, path.join(work, "model.gguf"), path.join(work, "fixture.cjs")];
    if (cpu) targets.push(path.join(work, "aether-cli.exe"), path.join(work, "specializer-tiny.js"));
    for (const [i, target] of targets.entries()) {
      if (cpu && i === 1) {
        await require("./specializer-scope").stageModel(files[i], work, trained ? require("./specializer-digit").model : { bytes: tiny().length, sha256: digest(tiny()) });
      } else fs.copyFileSync(files[i], target, fs.constants.COPYFILE_EXCL);
      // Windows preserves read-only attributes. Only the disposable copy
      // may be changed so the native helper can remove it on shutdown.
      fs.chmodSync(target, 0o600);
    }
    if (coding || config.codingFixture) {
      const hashes = require("./specializer-capture").frozen().map(t => digest(JSON.stringify(t.args)));
      const file = path.join(work, "order.json");
      fs.writeFileSync(file, JSON.stringify(hashes), { flag: "wx" });
      targets.push(file);
    }
    if (digit) {
      const file = path.join(work, "order.json");
      fs.writeFileSync(file, JSON.stringify([digest(JSON.stringify(require("./specializer-digit").diagnostic()))]), { flag: "wx" });
      targets.push(file);
    }
    if (cpu) {
      staged = lockFiles(targets);
      const reader = createInterface({ input: staged.stdout });
      assert.equal((await once(reader, "line", { signal: AbortSignal.timeout(10000) }))[0], "LOCKED");
    }
    const backendSha256 = await fullHash(cpu ? targets[3] : backend);
    const weightsSha256 = await fullHash(path.join(work, "model.gguf"));
    const scriptSha256 = await fullHash(path.join(work, "fixture.cjs"));
    if (digit) {
      assert.equal(backendSha256, backendPin);
      assert.equal(weightsSha256, trained ? require("./specializer-digit").model.sha256 : digest(tiny()));
    }
    const args = ["fixture.cjs", cpu ? "model.gguf" : weights, String(sentinel.address().port), digit ? mode : coding || config.codingFixture ? "coding" : config.tree === true ? "tree" : "single"];
    if (mode === "probe-fixture" && config.bad === true) args.push("bad");
    fs.writeFileSync(path.join(work, "launch.json"), JSON.stringify({
      executable: backend, arguments: args, cwd: work, mode: "test", profile: "standard"
    }), { flag: "wx" });
    child = spawn(helper, ["--process", work], { detached: true, stdio: ["pipe", "pipe", "inherit"], windowsHide: true,
      env: { ...env, MANA_SANDBOX_PARENT_PID: String(process.pid) } });
    closed = once(child, "close");
    const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    async function read(timeout = 10000) {
      let timer;
      try {
        const line = await Promise.race([reader.next(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("PIPE_TIMEOUT")), timeout);
        })]);
        assert(!line.done && Buffer.byteLength(line.value) <= 65536);
        return line.value;
      } finally { clearTimeout(timer); }
    }
    const { pid, denied, descendant, exe, model, image, writeDenied } = JSON.parse(await read(coding || digit ? 60000 : 10000));
    if (cpu) {
      assert(exe === targets[3] && image === backendPin && backendSha256 === image && writeDenied === true);
      assert(model === weightsSha256 && model === (trained ? require("./specializer-digit").model.sha256 : digest(tiny())));
    }
    assert(["EACCES", "ETIMEDOUT"].includes(denied) && Number.isSafeInteger(pid) && pid > 0);
    const launch = { mode, backend: cpu ? exe : backend, ...(cpu ? { writeDenied } : {}), backendSha256, weights, weightsSha256, scriptSha256, pid, port: null,
      transport: "AppContainer-stdio", denied, helperPid: child.pid, args, ...(descendant ? { descendant } : {}) };
    const check = () => {
      if (cpu) assert(staged.exitCode === null && staged.signalCode === null);
      assert(!breached && child.exitCode === null && child.signalCode === null && lock.exitCode === null && lock.signalCode === null);
    };
    let sent = false;
    async function exchange(route, body) {
      if (digit) {
        assert(mode !== "probe-files" && !sent && route === "generate" && body === JSON.stringify(require("./specializer-digit").diagnostic()));
        sent = true;
      }
      check();
      child.stdin.write(JSON.stringify({ route, body }) + "\n");
      const raw = await read(coding || digit || config.codingFixture ? 60000 : 10000);
      check();
      return raw;
    }
    async function probe() {
      const reads = [];
      for (const route of ["/health", "/props", "/v1/models"]) reads.push(await exchange(route));
      verifyProbe(reads, launch);
      return reads;
    }
    if (!cpu) await probe();
    const result = await fn({ launch, exchange, probe, check });
    check();
    return result;
  } finally {
    try {
      if (staged) await unlock(staged);
      if (child) {
        child.stdin.end();
        const kill = setTimeout(() => child.kill(), 5000);
        const [code] = await closed.finally(() => clearTimeout(kill));
        assert.equal(code, 0);
        assert(!fs.existsSync(work));
      }
    } finally {
      if (work && !child) fs.rmSync(work, { recursive: true, force: true });
      if (sentinel.listening) await new Promise(resolve => sentinel.close(resolve));
      await unlock(lock);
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
