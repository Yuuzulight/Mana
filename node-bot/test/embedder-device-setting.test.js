const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const express = require("express");
const test = require("node:test");

const { createModelSettingsStore } = require("../model-settings-store");
const { createModelManagement } = require("../model-management");
const { createEmbedder } = require("../ai/embedder-runtime");
const { registerModelRoutes } = require("../server-routes");
const { withServer } = require("./helpers");

function tempModel() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-embedder-dev-"));
  const file = path.join(dir, "Qwen3-Embedding-0.6B-Q8_0.gguf");
  fs.writeFileSync(file, "GGUF");
  return file;
}

function fakeServer() {
  const spawns = [];
  const children = [];
  let up = false;
  return {
    spawns,
    children,
    spawn(bin, args, opts) {
      spawns.push({ bin, args, opts });
      up = true;
      const child = new EventEmitter();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        up = false;
        child.emit("exit", 0);
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      children.push(child);
      return child;
    },
    async fetch(url) {
      if (String(url).endsWith("/health")) {
        return { ok: up, json: async () => ({ status: "ok" }) };
      }
      return {
        ok: true,
        json: async () => ({ data: [{ index: 0, embedding: [0.5, 0.5] }] }),
      };
    },
  };
}

test("modelSettingsStore persists embedderDevice and lets MANA_EMBEDDER_DEVICE override it (#1483)", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-model-store-"));
  const store = createModelSettingsStore({ dataDir });

  assert.equal(store.getSavedEmbedderDevice(), null);
  assert.equal(store.getEmbedderDevice({}), "gpu");
  assert.equal(store.getEmbedderDeviceEnvOverride({}), null);

  assert.equal(store.setEmbedderDevice("CPU"), "cpu");
  assert.equal(store.getSavedEmbedderDevice(), "cpu");
  assert.equal(store.getEmbedderDevice({}), "cpu");

  // MANA_EMBEDDER_DEVICE overrides the saved preference
  assert.equal(store.getEmbedderDeviceEnvOverride({ MANA_EMBEDDER_DEVICE: "gpu" }), "gpu");
  assert.equal(store.getEmbedderDevice({ MANA_EMBEDDER_DEVICE: "gpu" }), "gpu");

  assert.throws(() => store.setEmbedderDevice("tpu"), /cpu.*gpu/i);
});

test("swapping embedder device stops active process and respawns in new mode without restart (#1483)", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-embed-swap-"));
  const model = tempModel();
  const env = { MANA_EMBEDDER_MODEL: model };
  const store = createModelSettingsStore({ dataDir });
  const server = fakeServer();
  const asked = [];

  const embedder = createEmbedder({
    env,
    getDevice: () => store.getEmbedderDevice(env),
    findServerBin: () => "C:\\llama\\llama-server.exe",
    spawn: server.spawn,
    fetch: server.fetch,
    sleep: async () => {},
    resourceCoordinator: {
      currentContext: () => null,
      acquire: async (req) => {
        asked.push(req);
        if (req.owner === "Embedding llama-server") {
          return {
            mode: req.estimate.vramMb > 0 ? "gpu" : "cpu",
            attachProcess() {},
            release() {},
          };
        }
        return { mode: "cpu", attachProcess() {}, release() {} };
      },
    },
  });

  const mgmt = createModelManagement({ env, modelSettingsStore: store, embedder });

  // Initially GPU, idle
  let status = mgmt.getModelStatus().embedder;
  assert.equal(status.device, "gpu");
  assert.equal(status.running, false);
  assert.equal(status.activeDevice, null);
  assert.ok(status.estimate.vramMb >= 2300);

  // First use starts on GPU
  await embedder.embed(["first recall"]);
  status = mgmt.getModelStatus().embedder;
  assert.equal(status.running, true);
  assert.equal(status.activeDevice, "gpu");
  assert.ok(server.spawns[0].args.includes("99"));

  // Swap to CPU: stops running GPU child immediately without restarting Mana
  const afterSwap = mgmt.setEmbedderDevice("cpu").embedder;
  assert.equal(server.children[0].killed, true);
  assert.equal(afterSwap.device, "cpu");
  assert.equal(afterSwap.running, false);
  assert.equal(afterSwap.activeDevice, null);
  assert.equal(afterSwap.estimate.vramMb, undefined);
  assert.ok(afterSwap.estimate.ramMb > 0);

  // Next embed starts in CPU mode
  await embedder.embed(["second recall"]);
  status = mgmt.getModelStatus().embedder;
  assert.equal(status.running, true);
  assert.equal(status.activeDevice, "cpu");
  assert.deepEqual(
    server.spawns[1].args.slice(server.spawns[1].args.indexOf("-ngl"), server.spawns[1].args.indexOf("-ngl") + 2),
    ["-ngl", "0"],
  );
  assert.equal(server.spawns[1].opts.env.CUDA_VISIBLE_DEVICES, "-1");

  // Switching back to GPU still keeps cpuAlternative for "Run on CPU instead?" when GPU is full
  mgmt.setEmbedderDevice("gpu");
  await embedder.embed(["third recall"]);
  const gpuRequests = asked.filter((r) => r.owner === "Embedding llama-server" && r.estimate?.vramMb > 0);
  assert.ok(gpuRequests.length >= 2);
  assert.ok(gpuRequests[1].cpuAlternative?.ramMb > 0);
});

test("POST /models/embedder-device enforces admin auth, updates state, and rejects invalid input (#1483)", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-embed-route-"));
  const store = createModelSettingsStore({ dataDir });
  let stopCalls = 0;
  const fakeEmbedder = {
    stop: () => { stopCalls += 1; },
    getStatus: () => ({
      enabled: true,
      model: "Qwen3-Embedding-0.6B-Q8_0.gguf",
      configuredDevice: store.getEmbedderDevice({}),
      running: false,
      activeDevice: null,
      estimate: store.getEmbedderDevice({}) === "cpu" ? { ramMb: 1122 } : { ramMb: 610, vramMb: 2300 },
    }),
  };
  const mgmt = createModelManagement({
    env: {},
    modelSettingsStore: store,
    embedder: fakeEmbedder,
    localGgufs: [],
  });

  const app = express();
  app.use(express.json());
  let allowAdmin = true;
  registerModelRoutes(app, {
    checkAdminAuth: (_req, res) => {
      if (!allowAdmin) {
        res.status(401).json({ error: "unauthorized" });
        return false;
      }
      return true;
    },
    modelManagement: mgmt,
  });

  await withServer(app, async (baseUrl) => {
    allowAdmin = false;
    const denied = await fetch(`${baseUrl}/models/embedder-device`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device: "cpu" }),
    });
    assert.equal(denied.status, 401);

    allowAdmin = true;
    const bad = await fetch(`${baseUrl}/models/embedder-device`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device: "quantum" }),
    });
    assert.equal(bad.status, 400);

    const ok = await fetch(`${baseUrl}/models/embedder-device`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device: "cpu" }),
    }).then((r) => r.json());
    assert.equal(stopCalls, 1);
    assert.equal(ok.embedder.device, "cpu");
    assert.equal(ok.embedder.estimate.ramMb, 1122);
  });
});
