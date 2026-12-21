"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { withServer, useTestAdminToken } = require("./helpers");

test("authenticated shutdown aborts stalled health and waits for the owned listener to exit", { timeout: 12000 }, async t => {
  const factory = require("../ai/llama-server-runtime");
  const create = factory.createLlamaServerRuntime;
  const stalled = Promise.withResolvers();
  const model = "C:\\fixture\\test.gguf";
  let child, port, runtime, healthSignal, spawns = 0, probes = 0;
  const events = [];
  t.after(async () => {
    if (child && child.exitCode == null && child.signalCode == null) {
      const done = once(child, "exit");
      child.kill();
      await done;
    }
  });
  t.mock.method(factory, "createLlamaServerRuntime", () => {
    runtime = create({
      env: { LLAMA_SERVER_BIN: "C:\\fixture\\fake.exe", LLAMA_MODEL: model, LLAMA_SERVER_VRAM_GUARD: "0" },
      fs: { existsSync: () => true }, probeHelp: () => "", registerExitHandlers: false,
      spawn() {
        spawns++;
        child = spawn(process.execPath, ["-e", `
          const server = require("node:http").createServer(() => process.send("stalled"));
          server.listen(0, "127.0.0.1", () => process.send(server.address().port));
        `], { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
        child.once("exit", () => events.push("exit"));
        return child;
      },
      async fetch(url, init) {
        if (!child) return { ok: false };
        probes++;
        healthSignal = init.signal;
        [port] = await once(child, "message");
        child.once("message", stalled.resolve);
        return fetch("http://127.0.0.1:" + port + "/health", init);
      },
    });
    return runtime;
  });
  t.mock.method(require("../../plugins/browser-automation"), "closeSession", async () => events.push("browser"));
  t.mock.method(process, "exit", () => events.push("process"));
  const admin = useTestAdminToken();
  const app = require("../server").createApp();
  await withServer(app, async base => {
    const start = assert.rejects(runtime.ensureServerConfig(model), { code: "LLAMA_SHUTTING_DOWN" });
    assert.equal(await Promise.race([stalled.promise, start]), "stalled");
    const result = await admin(base + "/admin/shutdown", { method: "POST" });
    await start;
    assert.equal(result.status, 200);
    assert.equal(healthSignal.aborted, true);
    assert.deepEqual(events.slice(0, 2), ["exit", "browser"]);
    assert.ok(child.exitCode != null || child.signalCode != null);
    await assert.rejects(runtime.ensureServerConfig(model), { code: "LLAMA_SHUTTING_DOWN" });
    const listener = require("node:net").createServer();
    listener.listen(port, "127.0.0.1");
    await once(listener, "listening");
    await new Promise(resolve => listener.close(resolve));
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual(events, ["exit", "browser", "process"]);
    assert.deepEqual([spawns, probes], [1, 1]);
  });
});

test("shutdown detaches from stalled props decoding and prevents late adoption", async () => {
  const state = { stopping: Promise.resolve(true) };
  const reading = Promise.withResolvers(), body = Promise.withResolvers();
  const context = {
    state, env: {}, configuredContext: () => 1, findLlamaServerBin: () => "fixture",
    fetchImpl: async (_, { signal }) => ({ ok: true, json() { reading.resolve(signal); return body.promise; } }),
  };
  const startup = require("../ai/llama/server-startup").createServerStartup(context);
  const lifecycle = require("../ai/llama/lifecycle").createLifecycle(context);
  const start = assert.rejects(startup.startServer("fixture"), { code: "LLAMA_SHUTTING_DOWN" });
  const signal = await reading.promise;
  await lifecycle.beginShutdown();
  await start;
  assert.equal(signal.aborted, true);
  body.resolve({ model_path: "fixture" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.model, undefined);
  assert.equal(state.pendingStarts.size, 0);
});

test("shutdown interrupts retry backoff without another attempt or fallback", async () => {
  const sleeping = Promise.withResolvers(), delay = Promise.withResolvers();
  let attempts = 0, fallbacks = 0;
  const context = {
    state: { startFailures: new Map() }, env: {}, nowMs: () => 0,
    findLlamaModel: () => "fixture",
    assertVramForSwap() { attempts++; throw Error("fixture busy"); },
    sleep(ms, _, { signal }) { sleeping.resolve(signal); return delay.promise; },
    backupProfileFor() { fallbacks++; },
  };
  const startup = require("../ai/llama/server-startup").createServerStartup(context);
  const lifecycle = require("../ai/llama/lifecycle").createLifecycle(context);
  const waiting = assert.rejects(startup.waitForServer({}), { code: "LLAMA_SHUTTING_DOWN" });
  const signal = await sleeping.promise;
  await lifecycle.beginShutdown();
  await waiting;
  assert.equal(signal.aborted, true);
  delay.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([attempts, fallbacks], [1, 0]);
});
