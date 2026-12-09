const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createGzip } = require("node:zlib");
const { pipeline } = require("node:stream/promises");
const tar = require("tar-stream");

const { extractBackendArchive } = require("../utils/backend-archive");
const { defaultLlamaContext } = require("../utils/backend-paths");
const { createLlamaBuildManager, readActivePointer, settleActiveBuild } = require("../llama-builds");
const { createFirstRunSetup, downloadAndVerifyArtifact } = require("../first-run-setup");
const { copyBundledWhisper, installWhisperBuild } = require("../whisper-builds");
const { findWhisperBin, findWhisperModel } = require("../whisper-discovery");
const { resolveWhisperLanguage } = require("../speech-vocabulary");

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-provisioning-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const digest = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

async function writeArchive(file, entries) {
  const archive = tar.pack();
  const write = pipeline(archive, createGzip(), fs.createWriteStream(file));
  for (const [header, content] of entries) archive.entry(header, content);
  archive.finalize();
  await write;
  return fs.readFileSync(file);
}

test("Apple Silicon reports the pinned native release, 4B/8K defaults and verified 8B option", async (t) => {
  const dir = workspace(t);
  const manager = createLlamaBuildManager({
    toolsDir: dir, platform: "darwin", arch: "arm64",
    fetch: () => assert.fail("Pinned Mac release must not require API lookup"),
  });
  const release = require("../macos-llama-release.json");
  const setup = createFirstRunSetup({
    rootDir: dir, env: {}, homedir: dir, platform: "darwin", arch: "arm64", llamaBuilds: manager,
    modelManagement: { getRecommendedModelProfile: () => ({ profile: "quality", detected: { ramMb: 24576 } }) },
    probeExternalPorts: false,
  });
  const report = await setup.detect();
  assert.equal(report.hardware.gpu.sharedMemory, true);
  assert.equal(report.hardware.contextTokens, 8192);
  assert.equal(report.hardware.recommendedTier, "default");
  assert.equal(report.backends.llama.offer.buildVariant, "bin-macos-arm64");
  assert.equal(report.backends.llama.offer.tag, release.tag_name);
  assert.equal(report.backends.llama.offer.sha256, release.assets[0].digest.slice(7));
  assert.equal(report.backends.gguf.offer.id, "gguf-default");
  assert.equal(report.backends.gguf.qualityOffer.id, "gguf-quality");
  assert.equal(report.backends.whisper.binOffer, null);
  assert.equal(report.backends.whisper.modelOffer.id, "whisper-model-base");
  assert.equal(defaultLlamaContext({ LLAMA_CONTEXT_CAP: "4096" }, "darwin", "arm64"), "4096");
  await assert.rejects(manager.installVariant("bin-win-cpu-x64"), { code: "invalid_variant" });
  await assert.rejects(manager.installVariant("bin-macos-x64"), { code: "invalid_variant" });
});

test("tar extraction rejects traversal, absolute paths, escaping links and case collisions", async (t) => {
  const dir = workspace(t);
  const permitted = [
    [{ name: "release/libggml-metal.1.dylib", mode: 0o755 }, "lib"],
    [{ name: "release/libggml-metal.dylib", type: "symlink", linkname: "libggml-metal.1.dylib" }],
  ];
  if (process.platform !== "win32") {
    const safe = path.join(dir, "allowed.tar.gz");
    await writeArchive(safe, permitted);
    await extractBackendArchive(safe, path.join(dir, "allowed"), { prefix: "release" });
    assert.equal(fs.readFileSync(path.join(dir, "allowed", "libggml-metal.dylib"), "utf8"), "lib");
  }
  const unsafe = [
    [[{ name: "release/../escape" }, "bad"]],
    [[{ name: "/release/escape" }, "bad"]],
    [[{ name: "release/C:stream" }, "bad"]],
    [[{ name: "release/libbad.dylib", type: "symlink", linkname: "../libggml-metal.1.dylib" }]],
    [[{ name: "release/libbad.dylib", type: "link", linkname: "release/foo" }]],
    [[{ name: "release/Model" }, "one"], [{ name: "release/model" }, "two"]],
    [[{ name: "release/libbad.dylib", type: "symlink", linkname: "libmissing.dylib" }]],
  ];
  for (const [index, entries] of unsafe.entries()) {
    const archive = path.join(dir, `bad-${index}.tar.gz`);
    await writeArchive(archive, entries);
    await assert.rejects(extractBackendArchive(archive, path.join(dir, `bad-${index}`), { prefix: "release" }),
      /Unsafe|Conflicting|Unsupported|Missing/);
  }
  assert.equal(fs.existsSync(path.join(dir, "escape")), false);
});

test("ZIP extraction rejects traversal in Windows runtime archives", async (t) => {
  const dir = workspace(t);
  const zip = path.join(dir, "bad.zip");
  // Stored ZIP with one file named Release/../../escape.
  fs.writeFileSync(zip, Buffer.from(
    "UEsDBBQAAAAAAAAAIQCOsOglBgAAAAYAAAAUAAAAUmVsZWFzZS8uLi8uLi9lc2NhcGVlc2NhcGVQSwECFAMUAAAAAAAAACEAjrDoJQYAAAAGAAAAFAAAAAAAAAAAAAAAgAEAAAAAUmVsZWFzZS8uLi8uLi9lc2NhcGVQSwUGAAAAAAEAAQBCAAAAOAAAAAAA",
    "base64",
  ));
  await assert.rejects(extractBackendArchive(zip, path.join(dir, "payload")), /invalid relative path|Unsafe/i);
  assert.equal(fs.existsSync(path.join(dir, "escape")), false);
});

test("downloads cannot overwrite a user model or publish an interrupted transfer", async (t) => {
  const dir = workspace(t);
  const original = Buffer.from("user model");
  const pinned = Buffer.from("verified model");
  const filename = "model.gguf";
  const target = path.join(dir, filename);
  fs.writeFileSync(target, original);
  const download = (fetchImpl) => downloadAndVerifyArtifact({
    url: "https://example.test/fixture", destDir: dir, filename,
    expectedSha256: digest(pinned), expectedSize: pinned.length, fetchImpl,
  });
  await assert.rejects(download(() => assert.fail("Must preserve user file")), { code: "exists" });
  assert.deepEqual(fs.readFileSync(target), original);
  fs.rmSync(target);
  await assert.rejects(download(() => new Response(new ReadableStream({
    start(controller) { controller.enqueue(pinned.subarray(0, 4)); controller.error(new Error("network cut")); },
  }))), /network cut/);
  assert.deepEqual(fs.readdirSync(dir), []);
  await download(() => new Response(pinned));
  await download(() => assert.fail("A verified file should be reused"));
  assert.deepEqual(fs.readFileSync(target), pinned);
});

test("failed activation preserves the rollback target, reaps abandoned staging, and refuses a downgrade", async (t) => {
  const dir = workspace(t);
  const toolsDir = path.join(dir, "tools");
  fs.mkdirSync(toolsDir);
  const legacy = path.join(toolsDir, "llama-b90-bin-ubuntu-x64");
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, "llama-server"), "legacy");
  const orphan = path.join(toolsDir, ".install-2147483647-minxyz");
  fs.mkdirSync(orphan);
  let rejectActivation = false;
  let build = 100;

  const fsImpl = {
    ...fs,
    renameSync(from, to) {
      if (rejectActivation && to === path.join(toolsDir, "active.json")) throw new Error("simulated pointer write failure");
      fs.renameSync(from, to);
    },
  };
  const manager = createLlamaBuildManager({
    toolsDir, platform: "linux", arch: "x64", fs: fsImpl,
    findLlamaServerBin: () => path.join(readActivePointer(toolsDir)?.active || legacy, "llama-server"),
    fetch: async (url) => {
      if (!url.startsWith("https://api.github.com/")) return new Response(fs.readFileSync(path.join(dir, "linux.tar.gz")));
      const tag = `b${build}`;
      const bytes = await writeArchive(path.join(dir, "linux.tar.gz"), [
        [{ name: `llama-${tag}/llama-server`, mode: 0o755 }, tag],
      ]);
      return new Response(JSON.stringify([{ tag_name: tag, assets: [{
        name: `llama-${tag}-bin-ubuntu-x64.tar.gz`, size: bytes.length, digest: `sha256:${digest(bytes)}`,
        browser_download_url: "https://example.test/fixture.tar.gz",
      }] }]));
    },
    runVersion: async (bin) => fs.readFileSync(bin, "utf8"),
  });
  const first = await manager.installVariant("bin-ubuntu-x64");
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.readFileSync(first.binPath, "utf8"), "b100");
  assert.equal(readActivePointer(toolsDir).previous, legacy);
  build = 200;
  rejectActivation = true;
  await assert.rejects(manager.installVariant("bin-ubuntu-x64"), /pointer write failure/);
  assert.equal(readActivePointer(toolsDir).active, first.dir);
  assert.equal(fs.readFileSync(path.join(legacy, "llama-server"), "utf8"), "legacy");
  rejectActivation = false;
  const second = await manager.installVariant("bin-ubuntu-x64");
  settleActiveBuild(toolsDir, fs, second.dir, new Error("startup failed"));
  assert.equal(readActivePointer(toolsDir).active, first.dir);
  assert.equal(readActivePointer(toolsDir).highWater, 200);
  build = 150;
  await assert.rejects(manager.installVariant("bin-ubuntu-x64"), { code: "downgrade" });
  assert.equal(readActivePointer(toolsDir).active, first.dir);
});

test("Whisper publishes verified CLI payloads, preserves an existing runtime on failure, and prefers a multilingual model for Mandarin", async (t) => {
  const root = workspace(t);
  const dir = path.join(root, "whisper");
  const filename = "whisper-macos-arm64.tar.gz";
  const archive = path.join(root, filename);
  async function bundle(content) {
    const bytes = await writeArchive(archive, [[{ name: "whisper-cli", mode: 0o755 }, content]]);
    return { filename, archive, sha256: digest(bytes), sizeBytes: bytes.length };
  }
  const original = await bundle("runtime v1");
  const install = (entry, run) => installWhisperBuild({
    dir, entry, platform: "darwin", run, copyVerified: (staging) => copyBundledWhisper(entry, staging),
  });
  const version = async () => ({ stdout: "--language LANG", stderr: "" });
  const installed = await install(original, version);
  assert.equal(findWhisperBin({ toolsDir: dir, env: {}, platform: "darwin" }), installed.binPath);
  const second = await bundle("runtime v2");
  await assert.rejects(install({ ...original, sizeBytes: second.sizeBytes }, () => assert.fail("Unverified archive executed")), /SHA-256/);
  await assert.rejects(install(second, async () => { throw new Error("binary failed"); }), /binary failed/);
  assert.equal(findWhisperBin({ toolsDir: dir, env: {}, platform: "darwin" }), installed.binPath);
  const newer = await install({ ...second, generation: 2 }, version);
  assert.equal(findWhisperBin({ toolsDir: dir, env: {}, platform: "darwin" }), newer.binPath);
  await bundle("runtime v1");
  await assert.rejects(install(original, version), /older whisper/);

  fs.writeFileSync(path.join(dir, "ggml-base.en.bin"), "");
  fs.writeFileSync(path.join(dir, "ggml-base.bin"), "");
  for (const [language, file] of [["en", "ggml-base.en.bin"], ["zh", "ggml-base.bin"], ["auto", "ggml-base.bin"]]) {
    assert.equal(resolveWhisperLanguage("", language), language);
    assert.equal(findWhisperModel({ toolsDir: dir, env: {}, language }), path.join(dir, file));
  }
});
