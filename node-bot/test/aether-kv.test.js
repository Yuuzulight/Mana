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
  const child = { on() {} };
  const state = {};
  let starts = 0;
  const env = { MANA_AETHER_KV: "aq4_0", LLAMA_SERVER_BIN: "/aether", LLAMA_SERVER_PORT: "57670",
    MANA_LOCAL_ONLY: "1", MANA_AETHER_VRAM_MB: "10240", MANA_AETHER_RAM_MB: "1" };
  const config = createServerConfig({ env, threads: 2, configuredContext: () => 4096,
    fs: { existsSync: () => true } });
  const runtime = createServerStartup({
    ...config, env, state, path: require("node:path"), configuredContext: () => 4096,
    fetchImpl: async () => ({ ok: starts > 0 }), nowMs: Date.now,
    registerExit() {}, refreshLoraAdapters() {},
    spawn(bin, args) {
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
