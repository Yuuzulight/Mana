const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { pipeline } = require("node:stream/promises");
const { extractBackendArchive } = require("./utils/backend-archive");
const { atomicWrite, makeStaging, syncDirectory, withActivationLock } = require("./utils/backend-installation");
const { resolveBinaryName } = require("./utils/platform-adapter");

const MAC_WHISPER_VERSION = "1.9.6";

function bundledWhisper(env, platform, arch) {
  if (platform !== "darwin" || arch !== "arm64" || !env.MANA_WHISPER_BUNDLE_DIR) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(env.MANA_WHISPER_BUNDLE_DIR, "manifest.json"), "utf8"));
    if (manifest.version !== MAC_WHISPER_VERSION || manifest.arch !== "arm64" ||
        !/^[a-f0-9]{64}$/.test(manifest.sha256) ||
        !Number.isSafeInteger(manifest.sizeBytes) || manifest.sizeBytes <= 0 || manifest.sizeBytes > 64 * 1024 ** 2) {
      return null;
    }
    return {
      ...manifest,
      filename: "whisper-macos-arm64.tar.gz",
      archive: path.join(env.MANA_WHISPER_BUNDLE_DIR, "whisper-macos-arm64.tar.gz"),
      label: `whisper.cpp ${manifest.version} (Apple Silicon, Metal)`,
      id: "whisper-bin-macos-arm64",
      tier: "metal",
    };
  } catch {
    return null;
  }
}

function readWhisperActivation(dir, fsImpl = fs) {
  try {
    const state = JSON.parse(fsImpl.readFileSync(path.join(dir, "active-runtime.json"), "utf8"));
    if (/^[a-f0-9]{64}$/.test(state.active) && Number.isSafeInteger(state.generation)) return state;
  } catch {}
  return null;
}

function findManagedWhisperBin(dir, platform, fsImpl = fs) {
  const state = readWhisperActivation(dir, fsImpl);
  const filename = resolveBinaryName("whisper-cli", platform);
  for (const hash of [state?.active, state?.previous]) {
    if (!/^[a-f0-9]{64}$/.test(hash || "")) continue;
    const bin = path.join(dir, ".builds", hash, filename);
    if (fsImpl.existsSync(bin)) return bin;
  }
  return null;
}

async function installWhisperBuild({ dir, entry, platform, copyVerified, extract = extractBackendArchive,
  run = promisify(execFile), onProgress }) {
  const staging = makeStaging(dir);
  const candidate = path.join(staging, "payload");
  const bin = resolveBinaryName("whisper-cli", platform);
  const activeFile = path.join(dir, "active-runtime.json");
  // The packed macOS version is part of the trusted app. Windows builds are
  // pinned by the catalog. Increment the generation when either pin changes.
  const generation = entry.generation || 1;
  try {
    if (generation < (readWhisperActivation(dir)?.generation || 0)) {
      throw new Error("Refusing to install an older whisper.cpp build");
    }
    const archive = await copyVerified(staging);
    onProgress?.({ step: "Extracting whisper.cpp" });
    await extract(archive, candidate);
    let runtime = candidate;
    if (!fs.existsSync(path.join(runtime, bin))) runtime = path.join(candidate, "Release");
    const result = await run(path.join(runtime, bin), ["--help"], {
      cwd: runtime, timeout: 30000, windowsHide: true,
    });
    if (!/language/i.test(`${result.stdout}${result.stderr}`)) throw new Error("whisper-cli did not report language support");
    const target = path.join(dir, ".builds", entry.sha256);
    withActivationLock(dir, fs, () => {
      const state = readWhisperActivation(dir);
      if (generation < (state?.generation || 0)) throw new Error("Refusing to install an older whisper.cpp build");
      if (state?.active === entry.sha256 && fs.existsSync(path.join(target, bin))) return;
      if (state?.previous === entry.sha256 && fs.existsSync(path.join(target, bin))) {
        // Explicit Windows CPU/CUDA switching can select either pinned build.
        atomicWrite(activeFile, JSON.stringify({ active: entry.sha256, previous: state.active, generation }));
        return;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.rmSync(target, { recursive: true, force: true });
      syncDirectory(runtime);
      fs.renameSync(runtime, target);
      syncDirectory(path.dirname(target));
      try {
        atomicWrite(activeFile, JSON.stringify({
          active: entry.sha256, previous: state?.active === entry.sha256 ? state.previous : state?.active, generation,
        }));
      } catch (error) {
        fs.rmSync(target, { recursive: true, force: true });
        throw error;
      }
    });
    return { dir: target, binPath: path.join(target, bin) };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function copyBundledWhisper(entry, staging) {
  const hash = createHash("sha256");
  let bytes = 0;
  const archive = path.join(staging, entry.filename);
  await pipeline(fs.createReadStream(entry.archive), async function* (source) {
    for await (const chunk of source) {
      bytes += chunk.length;
      if (bytes > entry.sizeBytes) throw new Error("Unexpected bundled whisper.cpp archive size");
      hash.update(chunk);
      yield chunk;
    }
  }, fs.createWriteStream(archive, { flags: "wx", mode: 0o600 }));
  if (bytes !== entry.sizeBytes || hash.digest("hex") !== entry.sha256) {
    throw new Error("Bundled whisper.cpp failed SHA-256 verification");
  }
  return archive;
}

module.exports = { bundledWhisper, copyBundledWhisper, findManagedWhisperBin, installWhisperBuild };
