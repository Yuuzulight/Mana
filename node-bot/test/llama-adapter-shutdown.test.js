"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { withServer, useTestAdminToken } = require("./helpers");
const factory = require("../ai/llama-server-runtime");
const create = factory.createLlamaServerRuntime;
const model = "C:\\fixture\\test.gguf";
const options = {
  env: { LLAMA_SERVER_BIN: "C:\\fixture\\fake.exe", LLAMA_MODEL: model, LLAMA_SERVER_VRAM_GUARD: "0" },
  fs: { existsSync: () => true }, probeHelp: () => "", registerExitHandlers: false,
};

test("authenticated shutdown during adapter discovery", async t => {
  const admin = useTestAdminToken();
  let runtime, events;
  // The server module is cached. Route shutdown to a fresh runtime per case.
  t.mock.method(factory, "createLlamaServerRuntime", () => ({
    ...create(options),
    beginShutdown: () => runtime.beginShutdown(),
    stopAndWait: () => runtime.stopAndWait(),
  }));
  t.mock.method(require("../../plugins/browser-automation"), "closeSession", async () => events.push("browser"));
  t.mock.method(process, "exit", () => events.push("process"));
  const { createApp } = require("../server");
  for (const stage of ["GET", "JSON", "POST"]) {
    await t.test(stage, { timeout: 10000 }, async t => {
      events = [];
      let child, port, signal, spawns = 0;
      const calls = [];
      const stalled = Promise.withResolvers(), late = Promise.withResolvers();
      const list = [{ id: 1, path: "companion.gguf" }];
      t.after(async () => {
        late.resolve();
        if (child && child.exitCode == null && child.signalCode == null) {
          const exited = once(child, "exit");
          child.kill();
          await exited;
        }
      });
      runtime = create({
        ...options,
        spawn() {
          spawns++;
          child = spawn(process.execPath, ["-e", `
            const server = require("node:http").createServer((req, res) => {
              if (req.url === "/health") return res.end("ok");
              if (process.argv[1] === "POST" && req.method === "GET")
                return res.end(JSON.stringify([{ id: 1, path: "companion.gguf" }]));
              if (process.argv[1] === "JSON") res.write("[");
              process.send("stalled");
            });
            server.listen(0, "127.0.0.1", () => process.send(server.address().port));
          `, stage], { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
          child.once("exit", () => events.push("exit"));
          return child;
        },
        async fetch(url, init) {
          if (!child) return { ok: false };
          if (!port) [port] = await once(child, "message");
          const target = "http://127.0.0.1:" + port + new URL(url).pathname;
          if (url.endsWith("/health")) return fetch(target, init);
          calls.push(init.method || "GET");
          signal = init.signal;
          if (stage !== "JSON" && stage === calls.at(-1)) child.once("message", stalled.resolve);
          // Model a transport returning success late despite native fetch abort.
          try {
            const response = await fetch(target, init);
            if (stage !== "JSON") return response;
            return { ok: true, async json() {
              const reading = response.json();
              stalled.resolve("stalled");
              try { return await reading; }
              catch { await late.promise; return list; }
            } };
          } catch {
            await late.promise;
            return { ok: true, json: async () => list };
          }
        },
      });
      await withServer(createApp(), async base => {
        const start = assert.rejects(runtime.waitForServer({}), { code: "LLAMA_SHUTTING_DOWN" });
        assert.equal(await Promise.race([stalled.promise, start]), "stalled");
        const result = await admin(base + "/admin/shutdown", { method: "POST" });
        await start;
        assert.equal(result.status, 200);
        assert.equal(signal.aborted, true);
        assert.deepEqual(events.slice(0, 2), ["exit", "browser"]);
        assert.ok(child.exitCode != null || child.signalCode != null);
        const listener = require("node:net").createServer();
        listener.listen(port, "127.0.0.1");
        await once(listener, "listening");
        await new Promise(resolve => listener.close(resolve));
        late.resolve();
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.deepEqual(events, ["exit", "browser", "process"]);
        assert.deepEqual(calls, stage === "POST" ? ["GET", "POST"] : ["GET"]);
        assert.equal(runtime.hasLoraAdapters(), false);
        assert.equal(runtime.getActiveLoraAdapter(), null);
        await assert.rejects(runtime.waitForServer({}), { code: "LLAMA_SHUTTING_DOWN" });
        assert.equal(spawns, 1);
      });
    });
  }
});

for (const blocked of [1, 2]) {
  test("shutdown fences late admission at level " + blocked, async () => {
    const entered = Promise.withResolvers(), late = Promise.withResolvers();
    let count = 0, releases = 0, probes = 0;
    const runtime = create({
      ...options,
      fetch() { probes++; throw Error("unexpected probe"); },
      resourceCoordinator: {
        scope: (_, run) => run(), currentContext: () => null,
        async acquire({ signal }) {
          if (++count === blocked) {
            entered.resolve(signal);
            await late.promise;
          }
          return { release() { releases++; } };
        },
      },
    });
    const start = assert.rejects(runtime.waitForServer({}), { code: "LLAMA_SHUTTING_DOWN" });
    const signal = await entered.promise;
    await runtime.beginShutdown();
    assert.equal(signal.aborted, true);
    await start;
    late.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([count, releases, probes], [blocked, blocked, 0]);
  });
}
