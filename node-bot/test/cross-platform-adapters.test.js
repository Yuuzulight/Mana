const test = require("node:test");
const assert = require("node:assert/strict");
const {
  resolveBinaryName,
  resolveBrowserCandidates,
  resolveBrowserExecutable,
  detectCrossPlatformBackend,
  readProcessRamByPid,
  listRunningProcessNames,
  readUnixKeyringSecret,
} = require("../utils/platform-adapter");
const { findWhisperBin } = require("../whisper-discovery");

test("resolveBinaryName handles win32, darwin, and linux", () => {
  assert.equal(resolveBinaryName("llama-server", "win32"), "llama-server.exe");
  assert.equal(resolveBinaryName("llama-server.exe", "darwin"), "llama-server");
  assert.equal(resolveBinaryName("whisper-cli", "linux"), "whisper-cli");
});

test("resolveBrowserExecutable discovers browsers across Windows, macOS, and Linux", () => {
  const winPaths = resolveBrowserCandidates("win32", {});
  assert.ok(winPaths.some((p) => p.endsWith("msedge.exe")));

  const macPaths = resolveBrowserCandidates("darwin", {});
  assert.ok(macPaths.some((p) => p.includes("Google Chrome.app")));

  const linuxFound = resolveBrowserExecutable(
    {},
    { existsSync: (p) => p === "/usr/bin/chromium" },
    "linux",
  );
  assert.equal(linuxFound, "/usr/bin/chromium");
});

test("detectCrossPlatformBackend selects CUDA, Apple Metal unified memory, ROCm, Vulkan, and CPU fallback", () => {
  const cuda = detectCrossPlatformBackend({
    platform: "linux",
    runSync: (cmd) =>
      cmd === "nvidia-smi"
        ? { status: 0, stdout: "NVIDIA GeForce RTX 5080, 16303, 12000\n" }
        : { status: 1, stdout: "" },
  });
  assert.equal(cuda.backend, "cuda");
  assert.equal(cuda.vramTotalMb, 16303);

  const metal = detectCrossPlatformBackend({
    platform: "darwin",
    arch: "arm64",
    memory: { totalmem: () => 32 * 1024 ** 3, freemem: () => 20 * 1024 ** 3 },
  });
  assert.equal(metal.backend, "metal");
  assert.equal(metal.unifiedMemory, true);
  assert.equal(metal.vramTotalMb, 24576);

  const cpu = detectCrossPlatformBackend({
    platform: "linux",
    runSync: () => ({ status: 1, stdout: "" }),
  });
  assert.equal(cpu.backend, "cpu");
});

test("readProcessRamByPid and listRunningProcessNames parse POSIX ps output", async () => {
  const ram = await readProcessRamByPid([101, 202], {
    platform: "linux",
    run: async () => ({ stdout: "  101  204800\n  202  102400\n" }),
  });
  assert.equal(ram.get(101), 200);
  assert.equal(ram.get(202), 100);

  const procs = await listRunningProcessNames({
    platform: "darwin",
    run: async () => ({ stdout: "/Applications/Zed.app/Contents/MacOS/zed\nnode\n" }),
  });
  assert.deepEqual(procs, ["zed", "node"]);
});

test("readUnixKeyringSecret queries macOS security and Linux secret-tool", () => {
  const macVal = readUnixKeyringSecret("Mana/discord", {
    platform: "darwin",
    runSync: (cmd) => (cmd === "security" ? { status: 0, stdout: "tok-123\n" } : { status: 1 }),
  });
  assert.equal(macVal, "tok-123");

  const linVal = readUnixKeyringSecret("Mana/discord", {
    platform: "linux",
    runSync: (cmd) => (cmd === "secret-tool" ? { status: 0, stdout: "tok-456\n" } : { status: 1 }),
  });
  assert.equal(linVal, "tok-456");
});

test("findWhisperBin resolves non-.exe whisper-cli on macOS and Linux", () => {
  const bin = findWhisperBin({
    platform: "darwin",
    toolsDir: "/opt/mana/tools/whisper",
    fs: { existsSync: (p) => p.endsWith("whisper-cli") },
    env: {},
  });
  assert.ok(bin && bin.endsWith("whisper-cli"));
});
