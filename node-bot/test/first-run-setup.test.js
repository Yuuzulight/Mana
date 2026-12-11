const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  FIRST_RUN_CATALOG,
  createFirstRunSetup,
  detectLocalBackends,
  downloadAndVerifyArtifact,
} = require("../first-run-setup");
const { createLlamaBuildManager } = require("../llama-builds");
const { createModelManagement } = require("../model-management");
const { createModelSettingsStore } = require("../model-settings-store");
const { MobileDeviceStore } = require("../mobile-device-store");
const { createApp } = require("../server");
const { useTempDir, withServer } = require("./helpers");

useTempDir("MANA_MODEL_SETTINGS_DIR");

function sha256Hex(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-first-run-"));
  const rootDir = path.join(dir, "mana");
  const homeDir = path.join(dir, "home");
  const settingsDir = path.join(dir, "settings");
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(settingsDir, { recursive: true });
  return {
    dir,
    rootDir,
    homeDir,
    settingsDir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test("FIRST_RUN_CATALOG entries all have valid kinds, URLs, sizes, and 64-hex SHA-256 digests", () => {
  assert.ok(FIRST_RUN_CATALOG.length >= 6);
  const ids = new Set();
  for (const entry of FIRST_RUN_CATALOG) {
    assert.ok(entry.id && !ids.has(entry.id), `duplicate or empty id: ${entry.id}`);
    ids.add(entry.id);
    assert.ok(["gguf", "whisper-model", "whisper-bin"].includes(entry.kind), `unexpected kind: ${entry.kind}`);
    assert.ok(entry.tier, `missing tier for ${entry.id}`);
    assert.ok(entry.filename, `missing filename for ${entry.id}`);
    assert.match(entry.url, /^https:\/\//);
    assert.ok(Number.isFinite(entry.sizeBytes) && entry.sizeBytes > 0, `invalid sizeBytes for ${entry.id}`);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/, `invalid sha256 for ${entry.id}`);
  }
});

test("downloadAndVerifyArtifact verifies SHA-256, streams via .staging/*.part, and atomically moves into destDir", async () => {
  const ws = makeTempWorkspace();
  try {
    const destDir = path.join(ws.rootDir, "tools", "llama", "gguf-models");
    const payload = Buffer.from("GGUF-verified-test-payload");
    const expected = sha256Hex(payload);
    const progressEvents = [];

    const result = await downloadAndVerifyArtifact({
      url: "https://example.test/model.gguf",
      destDir,
      filename: "test-model.gguf",
      expectedSha256: expected,
      onProgress: (p) => progressEvents.push(p),
      fetchImpl: async () =>
        new Response(payload, {
          status: 200,
          headers: { "content-length": String(payload.length) },
        }),
    });

    assert.equal(result.ok, true);
    assert.equal(result.sha256, expected);
    assert.equal(result.path, path.join(destDir, "test-model.gguf"));
    assert.equal(fs.readFileSync(result.path).toString(), payload.toString());
    assert.equal(fs.existsSync(path.join(destDir, ".staging", "test-model.gguf.part")), false);
    assert.ok(progressEvents.length >= 1);
  } finally {
    ws.cleanup();
  }
});

test("downloadAndVerifyArtifact fails closed on SHA-256 mismatch and deletes .part file", async () => {
  const ws = makeTempWorkspace();
  try {
    const destDir = path.join(ws.rootDir, "downloads");
    const payload = Buffer.from("tampered-bytes");
    const wrongHash = "a".repeat(64);

    await assert.rejects(
      () =>
        downloadAndVerifyArtifact({
          url: "https://example.test/tampered.gguf",
          destDir,
          filename: "tampered.gguf",
          expectedSha256: wrongHash,
          fetchImpl: async () => new Response(payload, { status: 200 }),
        }),
      { code: "hash_mismatch" },
    );

    assert.equal(fs.existsSync(path.join(destDir, "tampered.gguf")), false);
    assert.equal(fs.existsSync(path.join(destDir, ".staging", "tampered.gguf.part")), false);
  } finally {
    ws.cleanup();
  }
});

test("downloadAndVerifyArtifact fails closed before fetching when expectedSha256 is missing or malformed, or filename traverses", async () => {
  const ws = makeTempWorkspace();
  try {
    let fetched = false;
    const fetchImpl = async () => {
      fetched = true;
      return new Response("ok");
    };

    for (const badHash of [undefined, null, "", "not-a-hash", "abc123"]) {
      await assert.rejects(
        () =>
          downloadAndVerifyArtifact({
            url: "https://example.test/a.gguf",
            destDir: ws.dir,
            filename: "a.gguf",
            expectedSha256: badHash,
            fetchImpl,
          }),
        { code: "missing_hash" },
      );
    }

    for (const badName of ["../evil.gguf", "sub/evil.gguf", "sub\\evil.gguf", "..", ""]) {
      await assert.rejects(
        () =>
          downloadAndVerifyArtifact({
            url: "https://example.test/a.gguf",
            destDir: ws.dir,
            filename: badName,
            expectedSha256: "b".repeat(64),
            fetchImpl,
          }),
        { code: "invalid_input" },
      );
    }

    assert.equal(fetched, false, "must fail closed before issuing HTTP request");
  } finally {
    ws.cleanup();
  }
});

test("detectLocalBackends detects missing backends, external GGUFs, and installed backends accurately", async () => {
  const ws = makeTempWorkspace();
  try {
    const store = createModelSettingsStore({ dataDir: ws.settingsDir });
    const modelManagement = createModelManagement({
      env: {},
      searchDir: path.join(ws.rootDir, "tools", "llama"),
      modelSettingsStore: store,
      spawnSync: () => ({ status: 1, error: new Error("no nvidia-smi") }),
      totalmem: () => 24 * 1024 * 1024 * 1024,
    });

    const mockLlamaBuilds = {
      getStatus: () => ({ current: null }),
      checkVariant: async (variant) => ({
        variant,
        latest: {
          tag: "b13030",
          build: 13030,
          folder: `llama-b13030-${variant}`,
          digestAvailable: true,
          assets: [
            {
              name: `llama-b13030-${variant}.zip`,
              size: 38682370,
              url: "https://example.test/llama.zip",
              digest: `sha256:${"c".repeat(64)}`,
            },
          ],
        },
      }),
    };

    // 1. Clean machine with an external LM Studio GGUF + Ollama folder
    const lmStudioDir = path.join(ws.homeDir, ".lmstudio", "models", "qwen");
    fs.mkdirSync(lmStudioDir, { recursive: true });
    const extModelPath = path.join(lmStudioDir, "Qwen3-4B-Q4_K_M.gguf");
    fs.writeFileSync(extModelPath, "GGUF-external");
    fs.mkdirSync(path.join(ws.homeDir, ".ollama"), { recursive: true });

    const report1 = await detectLocalBackends({
      rootDir: ws.rootDir,
      env: {},
      modelManagement,
      llamaBuilds: mockLlamaBuilds,
      homedir: ws.homeDir,
      localAppData: path.join(ws.dir, "localappdata"),
      appData: path.join(ws.dir, "appdata"),
      platform: "win32",
      gpu: { vendor: "nvidia", name: "RTX 4070", vramMb: 12288, cuda: true, sharedMemory: false },
      probeExternalPorts: false,
    });

    assert.equal(report1.hardware.gpu.name, "RTX 4070");
    assert.equal(report1.hardware.recommendedLlamaVariant, "cuda");
    assert.equal(report1.backends.llama.installed, false);
    assert.equal(report1.backends.llama.offer.tag, "b13030");
    assert.equal(report1.backends.llama.offer.digestAvailable, true);
    assert.equal(report1.backends.gguf.installed, false);
    assert.equal(report1.backends.gguf.status, "detected");
    assert.equal(report1.backends.gguf.bestDetected.path, extModelPath);
    assert.equal(report1.backends.whisper.installed, false);
    assert.ok(report1.backends.whisper.binOffer.sha256);
    assert.ok(report1.backends.whisper.modelOffer.sha256);
    assert.equal(report1.externalBackends.find((e) => e.id === "ollama")?.installed, true);
    assert.equal(report1.externalBackends.find((e) => e.id === "lmstudio")?.installed, true);

    // 2. Installed llama-server, whisper-cli, whisper model, and adopted GGUF
    const llamaDir = path.join(ws.rootDir, "tools", "llama", "llama-b13030-bin-win-cuda-12.4-x64");
    const whisperDir = path.join(ws.rootDir, "tools", "whisper");
    const whisperModelsDir = path.join(whisperDir, "models");
    fs.mkdirSync(llamaDir, { recursive: true });
    fs.mkdirSync(whisperModelsDir, { recursive: true });
    fs.writeFileSync(path.join(llamaDir, "llama-server.exe"), "bin");
    fs.writeFileSync(path.join(whisperDir, "whisper-cli.exe"), "bin");
    fs.writeFileSync(path.join(whisperModelsDir, "ggml-base.en.bin"), "bin");
    modelManagement.setModelPath(extModelPath);

    const report2 = await detectLocalBackends({
      rootDir: ws.rootDir,
      env: {},
      modelManagement,
      llamaBuilds: mockLlamaBuilds,
      homedir: ws.homeDir,
      localAppData: path.join(ws.dir, "localappdata"),
      appData: path.join(ws.dir, "appdata"),
      platform: "win32",
      gpu: { vendor: "nvidia", name: "RTX 4070", vramMb: 12288, cuda: true, sharedMemory: false },
      probeExternalPorts: false,
    });

    assert.equal(report2.backends.llama.installed, true);
    assert.equal(report2.backends.llama.offer, null);
    assert.equal(report2.backends.gguf.installed, true);
    assert.equal(report2.backends.gguf.offer, null);
    assert.equal(report2.backends.whisper.installed, true);
    assert.equal(report2.backends.whisper.binOffer, null);
    assert.equal(report2.backends.whisper.modelOffer, null);
    assert.equal(report2.offers.length, 0);
  } finally {
    ws.cleanup();
  }
});

test("createFirstRunSetup installs llama via llamaBuilds delegation, guards concurrent duplicate targets, and configures GGUF", async () => {
  const ws = makeTempWorkspace();
  try {
    const store = createModelSettingsStore({ dataDir: ws.settingsDir });
    const modelManagement = createModelManagement({
      env: {},
      searchDir: path.join(ws.rootDir, "tools", "llama"),
      modelSettingsStore: store,
      spawnSync: () => ({ status: 1, error: new Error("no nvidia-smi") }),
    });

    const llamaToolsDir = path.join(ws.rootDir, "tools", "llama");
    let releaseLlama;
    const llamaGate = new Promise((resolve) => {
      releaseLlama = resolve;
    });
    const delegatedVariants = [];
    const llamaBuilds = {
      getStatus: () => ({ current: null }),
      checkVariant: async (variant) => ({
        variant,
        latest: { tag: "b13030", build: 13030, folder: `llama-b13030-${variant}`, assets: [], digestAvailable: true },
      }),
      installVariant: async (variant, { onProgress }) => {
        delegatedVariants.push(variant);
        onProgress?.({ done: 5, total: 10, step: "Downloading" });
        await llamaGate;
        const binDir = path.join(llamaToolsDir, `llama-b13030-${variant}`);
        fs.mkdirSync(binDir, { recursive: true });
        fs.writeFileSync(path.join(binDir, "llama-server.exe"), "bin");
        return { ok: true, tag: "b13030", variant, dir: binDir, binPath: path.join(binDir, "llama-server.exe") };
      },
    };

    const fastGguf = FIRST_RUN_CATALOG.find((e) => e.id === "gguf-fast");
    const validGgufBytes = Buffer.from("GGUF-fake-fast-model");
    // Temporarily override fast catalog hash? No! Never tamper catalog in production;
    // instead test real downloadAndVerifyArtifact with matching hash AND test configureDetected + llama delegation.
    const setup = createFirstRunSetup({
      rootDir: ws.rootDir,
      env: {},
      modelManagement,
      llamaBuilds,
      homedir: ws.homeDir,
      localAppData: path.join(ws.dir, "localappdata"),
      appData: path.join(ws.dir, "appdata"),
      platform: "win32",
      gpu: { vendor: "nvidia", name: "RTX 4070", vramMb: 12288, cuda: true, sharedMemory: false },
      probeExternalPorts: false,
      fetchImpl: async () => new Response(validGgufBytes, { status: 200 }),
    });

    // Concurrent duplicate install guard for llama
    const firstLlamaInstall = setup.install({ target: "llama", tier: "cuda" });
    await assert.rejects(() => setup.install({ target: "llama", tier: "cuda" }), { code: "busy" });
    releaseLlama();
    const llamaRes = await firstLlamaInstall;
    assert.equal(llamaRes.ok, true);
    assert.deepEqual(delegatedVariants, ["bin-win-cuda-12.4-x64"]);
    assert.equal(setup.getProgress().llama.state, "done");

    // GGUF install against pinned catalog fails closed when mock body doesn't match real Hugging Face SHA-256
    assert.ok(fastGguf.sha256);
    await assert.rejects(() => setup.install({ target: "gguf", tier: "fast" }), { code: "hash_mismatch" });
    assert.equal(setup.getProgress().gguf.state, "failed");

    // configureDetected validates traversal and adopts valid GGUF
    await assert.rejects(() => setup.configureDetected({ kind: "gguf", path: "../../etc/passwd.gguf" }), {
      code: "invalid_input",
    });
    await assert.rejects(() => setup.configureDetected({ kind: "gguf", path: path.join(ws.dir, "missing.gguf") }), {
      code: "not_found",
    });
    await assert.rejects(
      () => setup.configureDetected({ kind: "openai_compatible", baseUrl: "https://evil.example/v1" }),
      { code: "invalid_input" },
    );

    const detectedFile = path.join(ws.homeDir, "Downloads", "local.gguf");
    fs.mkdirSync(path.dirname(detectedFile), { recursive: true });
    fs.writeFileSync(detectedFile, validGgufBytes);
    const configured = await setup.configureDetected({ kind: "gguf", path: detectedFile });
    assert.equal(configured.ok, true);
    assert.equal(configured.path, path.resolve(detectedFile));
    assert.equal(modelManagement.getModelStatus().selectedModelPath, path.resolve(detectedFile));

    // Adopting a detected local server must not reuse an earlier provider's key.
    modelManagement.setBrainSettings({
      type: "openai_compatible",
      baseUrl: "https://cloud.example/v1",
      apiKey: "prior-provider-test-key",
      model: "previous-model",
    });
    assert.equal(modelManagement.getModelStatus().brain.hasApiKey, true);

    const extConfigured = await setup.configureDetected({
      kind: "openai_compatible",
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      model: "qwen3:4b",
    });
    assert.equal(extConfigured.ok, true);
    assert.equal(modelManagement.getModelStatus().brain.type, "openai_compatible");
    assert.equal(modelManagement.getModelStatus().brain.hasApiKey, false);
    assert.equal(modelManagement.getModelStatus().brain.baseUrl, "http://127.0.0.1:11434/v1");

    await setup.configureDetected({ kind: "gguf", path: detectedFile });
    assert.equal(modelManagement.getModelStatus().brain.type, "local");
    assert.equal(modelManagement.getModelStatus().selectedModelPath, path.resolve(detectedFile));
  } finally {
    ws.cleanup();
  }
});

test("createLlamaBuildManager.installVariant downloads and verifies fresh llama.cpp build when none exists yet", async () => {
  const ws = makeTempWorkspace();
  try {
    const toolsDir = path.join(ws.rootDir, "tools", "llama");
    const zipBytes = Buffer.from("fake-llama-zip");
    const cudartBytes = Buffer.from("fake-cudart-zip");
    const releases = [
      {
        tag_name: "b13030",
        draft: false,
        assets: [
          {
            name: "llama-b13030-bin-win-cuda-12.4-x64.zip",
            size: zipBytes.length,
            browser_download_url: "https://example.test/llama.zip",
            digest: `sha256:${sha256Hex(zipBytes)}`,
          },
          {
            name: "cudart-llama-bin-win-cuda-12.4-x64.zip",
            size: cudartBytes.length,
            browser_download_url: "https://example.test/cudart.zip",
            digest: `sha256:${sha256Hex(cudartBytes)}`,
          },
        ],
      },
    ];

    const manager = createLlamaBuildManager({
      toolsDir,
      fetch: async (url) => {
        if (url.startsWith("https://api.github.com/")) return new Response(JSON.stringify(releases));
        if (url.endsWith("cudart.zip")) return new Response(cudartBytes);
        return new Response(zipBytes);
      },
      extractZip: async (_zip, dest) => {
        fs.mkdirSync(dest, { recursive: true });
        fs.writeFileSync(path.join(dest, "llama-server.exe"), "ok");
      },
      runVersion: async () => "llama-server b13030",
    });

    const installed = await manager.installVariant("bin-win-cuda-12.4-x64");
    assert.equal(installed.ok, true);
    assert.equal(installed.tag, "b13030");
    assert.equal(fs.existsSync(installed.binPath), true);
  } finally {
    ws.cleanup();
  }
});

test("HTTP /setup/backends* routes enforce default-deny (401), satellite prohibition (403), local-only mutation (403), and local admin access (200/202)", async () => {
  const ws = makeTempWorkspace();
  const priorToken = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = "setup-test-admin";
  const deviceFile = path.join(ws.dir, "devices.json");
  const deviceStore = new MobileDeviceStore(deviceFile);

  try {
    const store = createModelSettingsStore({ dataDir: ws.settingsDir });
    const modelManagement = createModelManagement({
      env: {},
      searchDir: path.join(ws.rootDir, "tools", "llama"),
      modelSettingsStore: store,
      spawnSync: () => ({ status: 1, error: new Error("no nvidia-smi") }),
    });
    const ggufFile = path.join(ws.homeDir, "Downloads", "adopted.gguf");
    fs.mkdirSync(path.dirname(ggufFile), { recursive: true });
    fs.writeFileSync(ggufFile, "GGUF-http-test");

    const firstRunSetup = createFirstRunSetup({
      rootDir: ws.rootDir,
      env: {},
      modelManagement,
      platform: "win32",
      homedir: ws.homeDir,
      localAppData: path.join(ws.dir, "localappdata"),
      appData: path.join(ws.dir, "appdata"),
      gpu: { vendor: "nvidia", name: "RTX 4070", vramMb: 12288, cuda: true, sharedMemory: false },
      probeExternalPorts: false,
      llamaBuilds: {
        getStatus: () => ({ current: null }),
        checkVariant: async () => ({ latest: { tag: "b13030", build: 13030, assets: [], digestAvailable: true } }),
        installVariant: async () => ({ ok: true, tag: "b13030" }),
      },
    });

    const desktopOrigin = "http://tauri.localhost";
    const app = createApp({
      deviceStore,
      firstRunSetup,
      env: { ...process.env, MANA_DESKTOP_ORIGINS: desktopOrigin },
    });
    await withServer(app, async (baseUrl) => {
      // Pair a satellite device to confirm 403 on /setup/*
      const reqRes = await fetch(`${baseUrl}/mobile/pair/request`, {
        method: "POST",
        headers: { "x-admin-token": "setup-test-admin" },
      });
      const { code } = await reqRes.json();
      const pairRes = await fetch(`${baseUrl}/mobile/pair/complete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, deviceName: "Sat", deviceType: "satellite", platform: "windows" }),
      });
      const paired = await pairRes.json();

      // 1. Unauthenticated -> 401
      assert.equal((await fetch(`${baseUrl}/setup/backends`)).status, 401);
      assert.equal((await fetch(`${baseUrl}/setup/backends/progress`)).status, 401);
      assert.equal((await fetch(`${baseUrl}/setup/backends/install`, { method: "POST" })).status, 401);
      assert.equal((await fetch(`${baseUrl}/setup/backends/configure-detected`, { method: "POST" })).status, 401);

      // 2. Satellite device token -> 403
      const satHeaders = { "x-device-token": paired.token, "content-type": "application/json" };
      assert.equal((await fetch(`${baseUrl}/setup/backends`, { headers: satHeaders })).status, 403);
      assert.equal((await fetch(`${baseUrl}/setup/backends/progress`, { headers: satHeaders })).status, 403);
      assert.equal(
        (await fetch(`${baseUrl}/setup/backends/install`, { method: "POST", headers: satHeaders, body: "{}" })).status,
        403,
      );
      assert.equal(
        (
          await fetch(`${baseUrl}/setup/backends/configure-detected`, {
            method: "POST",
            headers: satHeaders,
            body: "{}",
          })
        ).status,
        403,
      );

      // 3. Non-local admin request (forwarded from external IP) -> 403 on mutations
      const forwardedHeaders = {
        "x-admin-token": "setup-test-admin",
        "x-forwarded-for": "203.0.113.5",
        "content-type": "application/json",
      };
      assert.equal(
        (
          await fetch(`${baseUrl}/setup/backends/install`, {
            method: "POST",
            headers: forwardedHeaders,
            body: JSON.stringify({ target: "llama" }),
          })
        ).status,
        403,
      );
      assert.equal(
        (
          await fetch(`${baseUrl}/setup/backends/configure-detected`, {
            method: "POST",
            headers: forwardedHeaders,
            body: JSON.stringify({ kind: "gguf", path: ggufFile }),
          })
        ).status,
        403,
      );

      // 4. Local admin -> 200 GET, 200 configure-detected, 400 traversal, 200/202 install
      const adminHeaders = {
        "x-admin-token": "setup-test-admin",
        "content-type": "application/json",
        origin: desktopOrigin,
      };
      const getRes = await fetch(`${baseUrl}/setup/backends`, { headers: adminHeaders });
      assert.equal(getRes.status, 200);
      const report = await getRes.json();
      assert.equal(report.ok, true);
      assert.equal(report.hardware.gpu.name, "RTX 4070");

      const travRes = await fetch(`${baseUrl}/setup/backends/configure-detected`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ kind: "gguf", path: "../secret.gguf" }),
      });
      assert.equal(travRes.status, 400);

      const cfgRes = await fetch(`${baseUrl}/setup/backends/configure-detected`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ kind: "gguf", path: ggufFile }),
      });
      assert.equal(cfgRes.status, 200);
      const cfgBody = await cfgRes.json();
      assert.equal(cfgBody.ok, true);

      const installRes = await fetch(`${baseUrl}/setup/backends/install`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ target: "llama", tier: "cuda" }),
      });
      assert.equal(installRes.status, 200);
      const installBody = await installRes.json();
      assert.equal(installBody.ok, true);

      const progressRes = await fetch(`${baseUrl}/setup/backends/progress`, { headers: adminHeaders });
      assert.equal(progressRes.status, 200);
      assert.equal(progressRes.headers.get("access-control-allow-origin"), desktopOrigin);
      const { progress } = await progressRes.json();
      assert.equal(progress.llama.state, "done");
      assert.equal(progress.llama.percent, 100);
    });
  } finally {
    if (priorToken === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = priorToken;
    ws.cleanup();
  }
});
