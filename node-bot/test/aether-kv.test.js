const test = require("node:test");
const assert = require("node:assert/strict");
const { createServerConfig } = require("../ai/llama/server-config");

function build(overrides = {}, bin = "/aether", mmproj = null) {
  const env = { MANA_AETHER_KV: "aq4_0", MANA_LOCAL_ONLY: "1", LLAMA_SERVER_BIN: "/aether",
    MANA_AETHER_VRAM_MB: "10240", MANA_AETHER_RAM_MB: "1", ...overrides };
  return createServerConfig({ env, state: {}, threads: 2, configuredContext: () => 4096,
    fs: { existsSync: () => true }, isLocalModelSpec: () => true, supportsFlag: () => false,
    supportsLoadMode: () => false, findLoraAdapters: () => null, PROFILE_TUNING: {} })
    .buildServerArgs("/model.gguf", 57670, mmproj, "coding", bin);
}

test("explicit local Aether launch keeps CUDA and memory limits", () => {
  assert.deepEqual(build(), ["serve", "--kv-quant", "aq4_0", "--model", "/model.gguf",
    "--host", "127.0.0.1", "--port", "57670", "--device", "cuda", "--ctx", "4096",
    "--threads", "2", "--vram-budget-mb", "10240", "--ram-budget-mb", "1"]);
  const win = "C:\\bin\\aether-cli.exe";
  assert.equal(build({ LLAMA_SERVER_BIN: win }, win)[0], "serve");
});

test("invalid or unbounded opt-ins fail closed", () => {
  for (const env of [{ MANA_AETHER_KV: "auto" }, { MANA_LOCAL_ONLY: "0" },
    { MANA_AETHER_VRAM_MB: "0" }, { MANA_AETHER_RAM_MB: "-1" }, { MANA_AETHER_RAM_MB: undefined }]) {
    assert.throws(() => build(env), /Aether/);
  }
  assert.throws(() => build({}, "/llama-server"), /Aether/);
  assert.throws(() => build({}, "/aether", "/vision"), /Aether/);
});

test("ordinary launches retain llama-server arguments", () => {
  const args = build({ MANA_AETHER_KV: undefined }, "/llama-server");
  assert.equal(args[0], "-m");
  assert.ok(!args.includes("--kv-quant"));
});

test("AQ4 launch refuses an existing server without KV evidence", async () => {
  const { createServerStartup } = require("../ai/llama/server-startup");
  const { startServer } = createServerStartup({
    env: { MANA_AETHER_KV: "aq4_0", LLAMA_SERVER_BIN: "/aether" },
    state: {}, configuredContext: () => 4096, fetchImpl: async () => ({ ok: true }),
  });
  await assert.rejects(startServer("/model.gguf"), /free server port/);
});

test("runtime launches the selected Aether build with AQ4 and skips llama discovery", async () => {
  const { createServerStartup } = require("../ai/llama/server-startup");
  const child = { pid: 42, on() {} };
  const state = {};
  let starts = 0;
  const env = { MANA_AETHER_KV: "aq4_0", LLAMA_SERVER_BIN: "/aether", LLAMA_SERVER_PORT: "57670",
    MANA_LOCAL_ONLY: "1", MANA_AETHER_VRAM_MB: "10240", MANA_AETHER_RAM_MB: "1" };
  const config = createServerConfig({ env, platform: "win32", threads: 2, configuredContext: () => 4096,
    fs: { existsSync: () => true } });
  const runtime = createServerStartup({
    ...config, env, state, path: require("node:path"), configuredContext: () => 4096,
    ownsAetherListener: async (pid, port) => pid === 42 && port === 57670,
    fetchImpl: async () => ({ ok: starts > 0 }), nowMs: Date.now,
    registerExit() {}, refreshLoraAdapters() {},
    spawn(bin, args, options) {
      assert.equal(options.env.AETHER_MOE_PREAD, "1");
      assert.equal(options.env.AETHER_MOE_STAGING_ONLY, "1");
      ++starts;
      assert.equal(bin, "/aether");
      assert.deepEqual(args, build());
      return child;
    },
  });
  await runtime.startServer("/model.gguf", null, "coding");
  assert.equal(starts, 1);
  assert.equal(state.child, child);
  assert.equal(state.model, "/model.gguf");
});

const { createServerStartup } = require("../ai/llama/server-startup");
const { createLifecycle } = require("../ai/llama/lifecycle");
const { windowsListenerPid, ownsAetherListener } = require("../ai/llama/aether-server");
const { EventEmitter } = require("node:events");

function fixture(overrides = {}) {
  const child = Object.assign(new EventEmitter(), { pid: 421 });
  const state = { startFailures: new Map() };
  const calls = { requests: [], starts: [], kills: [], released: 0, ready: 0 };
  const env = { MANA_AETHER_KV: "aq4_0", LLAMA_SERVER_BIN: "/aether", LLAMA_SERVER_PORT: "57670" };
  const lease = { mode: "gpu", attachProcess(c) { assert.equal(c, child); }, release() { calls.released++; } };
  const { stop } = createLifecycle({
    state, env, waitForExit: async c => c === child,
    killProcessTree(c) { calls.kills.push(c); c.emit("exit", 0); },
  });
  const ctx = {
    env, state, stop, path: require("node:path"), configuredContext: () => 4096,
    buildServerArgs: () => build(), buildServerEnv: () => ({}), nowMs: Date.now,
    estimateLoadFootprintMb: () => assert.fail("full GGUF charged"),
    kvCacheMb: () => assert.fail("KV double counted"),
    supportsFlag: () => assert.fail("llama.cpp flag probe"),
    detectGpuVramUsage: () => assert.fail("unexpected telemetry request"),
    resourceRequest: {}, resourceCoordinator: { acquire: async r => { calls.requests.push(r); return lease; } },
    fetchImpl: async () => ({ ok: !!state.child }),
    ownsAetherListener: async (pid, port) => pid === child.pid && port === 57670,
    registerExit() { calls.ready++; }, refreshLoraAdapters() {},
    spawn(bin, args) { calls.starts.push([...args]); return child; },
    ...overrides,
  };
  return { ctx, child, calls, state, lease, runtime: createServerStartup(ctx) };
}

test("HTTP success during loading requires proof of ownership, stopping only our child", async () => {
  for (const owner of [async () => false, async () => undefined, async () => { throw Error("access denied"); }]) {
    const f = fixture({ ownsAetherListener: owner });
    let probes = 0;
    f.ctx.fetchImpl = async (_, options) => {
      assert.equal(options.redirect, "error");
      return { ok: ++probes === 3 };
    };
    f.ctx.sleep = async () => {};
    await assert.rejects(f.runtime.startServer("/model.gguf"), /listener ownership/);
    assert.equal(probes, 3);
    assert.deepEqual(f.calls.kills, [f.child]);
    assert.equal(f.calls.released, 1);
    assert.equal(f.calls.ready, 0);
    assert.equal(f.state.model, null);
    assert.equal(f.state.port, null);
  }
});

test("recheck ownership on reuse and reject a child that exited during inspection", async () => {
  const f = fixture();
  await f.runtime.startServer("/model.gguf");
  f.ctx.ownsAetherListener = async () => false;
  await assert.rejects(f.runtime.ensureServerConfig("/model.gguf"), /listener ownership/);
  assert.deepEqual(f.calls.kills, [f.child]);
  const g = fixture();
  g.ctx.ownsAetherListener = async () => { g.child.emit("exit", 1); return true; };
  await assert.rejects(g.runtime.startServer("/model.gguf"), /listener ownership/);
  assert.equal(g.calls.ready, 0);
  assert.deepEqual(g.calls.kills, []);
});

test("Windows listener parsing rejects ambiguity, wildcard and connected sockets", () => {
  const row = " TCP   127.0.0.1:57670  0.0.0.0:0   LISTENING   123";
  assert.equal(windowsListenerPid(row, 57670), 123);
  assert.equal(windowsListenerPid(row + "\n" + row.replace("123", "456"), 57670), null);
  assert.equal(windowsListenerPid(row.replace("127.0.0.1", "0.0.0.0"), 57670), null);
  assert.equal(windowsListenerPid(row.replace("0.0.0.0:0", "127.0.0.1:4242"), 57670), null);
});

test("OS identifies a real loopback listener and rejects a different PID", {
  skip: !["win32", "linux"].includes(process.platform),
}, async t => {
  const http = require("node:http");
  const server = http.createServer((req, res) => res.end("ok"));
  t.after(() => server.close());
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  assert.equal(await ownsAetherListener(process.pid, port), true);
  assert.equal(await ownsAetherListener(process.ppid, port), false);
  const f = fixture({ ownsAetherListener, fetchImpl: fetch });
  f.ctx.env.LLAMA_SERVER_PORT = String(port);
  f.child.pid = process.ppid;
  let first = true;
  f.ctx.fetchImpl = (...args) => {
    if (first) { first = false; return { ok: false }; }
    return fetch(...args);
  };
  await assert.rejects(f.runtime.startServer("/model.gguf"), /listener ownership/);
  assert.deepEqual(f.calls.kills, [f.child]);
  assert.equal(await (await fetch("http://127.0.0.1:" + port + "/health")).text(), "ok");
});

test("Aether admission uses effective budgets, retries without changing serve or offering CPU", async () => {
  const f = fixture();
  const args = build({ MANA_AETHER_VRAM_MB: "9216" });
  f.ctx.buildServerArgs = () => args;
  f.ctx.resourceCoordinator.acquire = async request => {
    f.calls.requests.push(request);
    if (f.calls.requests.length === 1) {
      throw Object.assign(Error("Waiting for ramMb: insufficient"), { code: "RESOURCE_WAIT_TIMEOUT" });
    }
    return f.lease;
  };
  await assert.rejects(f.runtime.startServer("/model.gguf"), { code: "RESOURCE_WAIT_TIMEOUT" });
  assert.equal(f.calls.requests.length, 1);
  assert.equal(f.calls.starts.length, 0);
  await f.runtime.startServer("/model.gguf");
  assert.deepEqual(f.calls.starts, [build({ MANA_AETHER_VRAM_MB: "9216" })]);
  for (const request of f.calls.requests) {
    assert.deepEqual(request.estimate, { ramMb: 516, vramMb: 11060 });
    assert.equal(request.cpuAlternative, null);
  }
  assert.equal(f.calls.ready, 1);
});

test("unexpected CPU lease is released before spawn and leaves Aether argv intact", async () => {
  const f = fixture();
  const args = build();
  f.ctx.buildServerArgs = () => args;
  f.lease.mode = "cpu";
  await assert.rejects(f.runtime.startServer("/model.gguf"), /CPU lease/);
  assert.deepEqual(args, build());
  assert.equal(f.calls.released, 1);
  assert.equal(f.calls.starts.length, 0);
});

test("uncoordinated Aether preflight checks mocked free VRAM against the configured budget", () => {
  let freeMb = 13000;
  const config = createServerConfig({
    env: { MANA_AETHER_KV: "aq4_0", MANA_AETHER_VRAM_MB: "10240", MANA_AETHER_RAM_MB: "1" },
    vramGuardEnabled: true, detectGpuVramUsage: () => ({ freeMb }),
  });
  config.assertVramForSwap("/large.gguf");
  for (freeMb of [12287, NaN]) assert.throws(() => config.assertVramForSwap("/large.gguf"), /12288/);
});

test("llama.cpp retains cache retry and approved CPU fallback", async () => {
  const f = fixture({
    env: {}, findLlamaServerBin: () => "llama-server", supportsFlag: () => true,
    estimateLoadFootprintMb: () => 100, kvCacheMb: () => 10,
    buildServerArgs: () => ["-m", "model", "-ngl", "99", "--cache-ram", "64"],
    ownsAetherListener: async () => assert.fail("unexpected ownership check"),
  });
  f.ctx.resourceCoordinator.acquire = async r => {
    f.calls.requests.push(r);
    if (f.calls.requests.length === 1) throw Object.assign(Error("Waiting for ramMb: low"), { code: "RESOURCE_WAIT_TIMEOUT" });
    return { ...f.lease, mode: "cpu" };
  };
  await f.runtime.startServer("model");
  assert.deepEqual(f.calls.requests.map(r => r.estimate.ramMb), [196, 132]);
  assert.deepEqual(f.calls.starts, [["-m", "model", "-ngl", "0", "--cache-ram", "0", "--device", "none", "--no-kv-offload"]]);
});

test("real coordinator waits for mocked host and device headroom before spawning once", async t => {
  const { createResourceCoordinator } = require("../utils/resource-coordinator");
  const available = { ramFreeMb: 515, vramFreeMb: 12287 };
  const coordinator = createResourceCoordinator({
    telemetry: async () => ({ ...available, at: Date.now() }),
  });
  t.after(() => coordinator.close());
  const ram = Promise.withResolvers(), vram = Promise.withResolvers();
  const f = fixture({
    resourceCoordinator: coordinator,
    resourceRequest: { onWait(event) {
      if (event.reason.startsWith("Waiting for ramMb:")) ram.resolve(event);
      if (event.reason.startsWith("Waiting for vramMb:")) vram.resolve(event);
    } },
  });
  const pending = f.runtime.startServer("/model.gguf");
  assert.equal((await ram.promise).cpuAlternative, null);
  assert.equal(f.calls.starts.length, 0);
  available.ramFreeMb = 516;
  await coordinator.refresh();
  assert.equal((await vram.promise).cpuAlternative, null);
  assert.equal(f.calls.starts.length, 0);
  available.vramFreeMb = 12288;
  await coordinator.refresh();
  await pending;
  assert.deepEqual(f.calls.starts, [build()]);
  assert.equal(coordinator.status().active.length, 1);
  f.ctx.stop();
  assert.equal(coordinator.status().active.length, 0);
});

test("Aether cannot become ready when its child exits during adapter refresh", async () => {
  const f = fixture();
  f.ctx.refreshLoraAdapters = async () => f.child.emit("exit", 1);
  await assert.rejects(f.runtime.startServer("/model.gguf"), /exited during readiness/);
  assert.equal(f.calls.ready, 0);
  assert.equal(f.state.model, null);
});

test("real Node child owns its ephemeral HTTP listener before readiness", {
  skip: !["win32", "linux"].includes(process.platform), timeout: 10000,
}, async t => {
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const child = spawn(process.execPath, ["-e", [
    "const server = require('node:http').createServer((req, res) => res.end('ok'));",
    "server.listen(0, '127.0.0.1', () => process.send(server.address().port));",
    "process.on('disconnect', () => process.exit(0));",
  ].join("\n")], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
  const exit = once(child, "exit");
  t.after(async () => {
    if (child.exitCode == null && child.signalCode == null) child.kill();
    await exit;
  });
  const [port] = await once(child, "message");
  let launched = false;
  const f = fixture({
    resourceCoordinator: null,
    ownsAetherListener,
    fetchImpl: (...args) => launched ? fetch(...args) : { ok: false },
    spawn() { launched = true; return child; },
  });
  f.ctx.env.LLAMA_SERVER_PORT = String(port);
  await f.runtime.startServer("/model.gguf");
  assert.equal(f.calls.ready, 1);
  assert.equal(f.state.child.pid, child.pid);
  assert.equal(f.state.port, port);
});

test("debounced model B completions require a healthy owned Aether listener for A", async () => {
  const { createCompletions } = require("../ai/llama/completions");
  for (const scenario of ["mismatch", "unknown", "unhealthy", "owned", "llama.cpp"]) {
    const requests = [];
    let checks = 0;
    const f = fixture({
      swapDebounceMs: 3000, nowMs: () => 12999, findLlamaModel: () => "B",
      async fetchImpl(url) {
        requests.push(new URL(url).pathname);
        return { ok: scenario !== "unhealthy" };
      },
      async ownsAetherListener() {
        checks++;
        if (scenario === "unknown") throw Error("PID unavailable");
        return scenario === "owned";
      },
    });
    if (scenario === "llama.cpp") f.ctx.env = {};
    Object.assign(f.state, { child: f.child, model: "A", port: 57670, loadedAt: 10000, ctx: 4096 });
    const completions = createCompletions({
      state: f.state, ensureServer: f.runtime.ensureServer,
      fetchImpl: f.ctx.fetchImpl, scheduleIdleShutdown() {},
    });
    const reply = completions.proxyChatCompletion({ messages: [] }, "coding");
    if (scenario === "owned" || scenario === "llama.cpp") {
      await reply;
      assert.equal(f.state.model, "A");
      assert.deepEqual(requests, scenario === "owned" ? ["/health", "/v1/chat/completions"] : ["/v1/chat/completions"]);
    } else {
      await assert.rejects(reply, /ownership|unhealthy/);
      assert.deepEqual(requests, ["/health"], scenario);
      if (scenario !== "unhealthy") assert.deepEqual(f.calls.kills, [f.child]);
    }
    assert.equal(checks, ["unhealthy", "llama.cpp"].includes(scenario) ? 0 : 1);
    assert.equal(f.calls.starts.length, 0);
  }
});

test("Windows Aether defaults preserve independent overrides and the parent environment", () => {
  const base = { MANA_AETHER_KV: "aq4_0" };
  const child = (env, platform = "win32") =>
    createServerConfig({ env: Object.freeze(env), platform }).buildServerEnv();
  const off = { ...base, AETHER_MOE_PREAD: "0", AETHER_MOE_STAGING_ONLY: "0" };
  assert.deepEqual(child(off), off);
  assert.deepEqual(child({ ...base, AETHER_MOE_PREAD: "0" }), { ...off, AETHER_MOE_STAGING_ONLY: "1" });
  assert.deepEqual(child({ ...base, AETHER_MOE_STAGING_ONLY: "0" }), { ...off, AETHER_MOE_PREAD: "1" });
  const mixed = { ...base, aether_moe_pread: "0", AETHER_MOE_STAGING_ONLY: "" };
  assert.deepEqual(child(mixed), mixed);
  const kv = { mana_aether_kv: "aq4_0" };
  assert.deepEqual(child(kv), { ...kv, AETHER_MOE_PREAD: "1", AETHER_MOE_STAGING_ONLY: "1" });
  const custom = {
    ...kv, AeThEr_MoE_StAgInG_OnLy: "0", aether_moe_parallel_pread: "1", AETHER_MOE_REUSE_RANK: "0",
  };
  assert.deepEqual(child(custom), { ...custom, AETHER_MOE_PREAD: "1" });
  assert.deepEqual(child(custom, "linux"), custom);
  assert.deepEqual(child({ ...base, AETHER_MOE_PARALLEL_PREAD: "0" }), {
    ...base, AETHER_MOE_PARALLEL_PREAD: "0", AETHER_MOE_PREAD: "1", AETHER_MOE_STAGING_ONLY: "1",
  });
  const unified = { mana_llama_unified_memory: "1" };
  assert.deepEqual(child(unified), { ...unified, GGML_CUDA_ENABLE_UNIFIED_MEMORY: "1" });
  assert.deepEqual(child({ ...kv, ...unified }, "linux"), { ...kv, ...unified });
  assert.deepEqual(child(base, "linux"), base);
  assert.deepEqual(child({}), {});
});
