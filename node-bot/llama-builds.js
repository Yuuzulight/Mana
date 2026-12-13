const defaultFs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");

// #693: atomic llama.cpp build updates with rollback (Jan-style). A new
// build is downloaded to tools/llama/.staging, checksum-verified, extracted
// beside the current one and smoke-tested; only then does one small pointer
// file (tools/llama/active.json) switch to it. llama-server-runtime.js reads
// that pointer before its LLAMA_SERVER_BIN/LLAMA_BIN fallbacks, and swaps it
// back when the new build then fails to start. .env is never rewritten.
// tools/llama/ is gitignored as a whole, so the pointer and staging are too.

// ggml-org marks the numbered bNNNNN builds as prereleases, and its
// /releases/latest is a differently-tagged release with no binaries, so
// this lists recent releases and picks the highest bNNNNN itself.
const RELEASES_URL = "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=20";
const GITHUB_HEADERS = { "User-Agent": "Mana", Accept: "application/vnd.github+json" };
const { extractBackendArchive } = require("./utils/backend-archive");
const { atomicWrite, makeStaging, syncDirectory, withActivationLock } = require("./utils/backend-installation");
const { resolveBinaryName } = require("./utils/platform-adapter");
const MACOS_RELEASE = require("./macos-llama-release.json");
const POINTER_FILE = "active.json";

function codedError(message, code) {
  return Object.assign(new Error(message), { code });
}

// "llama-b10507-bin-win-cuda-12.4-x64" -> { build: 10507, variant: "bin-win-cuda-12.4-x64" }
function parseBuildFolder(dir) {
  const match = /^llama-b(\d+)-(bin-[\w.-]+)$/.exec(path.win32.basename(String(dir || "")));
  return match ? { build: Number(match[1]), variant: match[2] } : null;
}

// One release's zip for this variant, plus the matching cudart runtime
// zip when the release publishes one (CUDA builds ship it separately and
// Mana's hand-installed build has those DLLs unpacked into the same folder).
function selectReleaseAssets(release, variant) {
  const tag = String(release?.tag_name || "");
  const tagMatch = /^b(\d+)$/.exec(tag);
  if (!tagMatch || release.draft) return null;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const main = assets.find((asset) =>
    [".zip", ".tar.gz"].some((ext) => asset.name === `llama-${tag}-${variant}${ext}`),
  );
  if (!main) return null;
  const cudart = assets.find((asset) =>
    asset.name === `cudart-llama-${variant}.zip` || asset.name === `cudart-llama-${tag}-${variant}.tar.gz`,
  );
  const picked = (cudart ? [main, cudart] : [main]).map((asset) => ({
    name: asset.name,
    size: asset.size,
    url: asset.browser_download_url,
    // GitHub's own per-asset digest; anything but a sha256 counts as missing.
    digest: /^sha256:[0-9a-f]{64}$/i.test(asset.digest || "") ? asset.digest.toLowerCase() : null,
  }));
  return {
    tag,
    build: Number(tagMatch[1]),
    folder: `llama-${tag}-${variant}`,
    assets: picked,
    digestAvailable: picked.every((asset) => asset.digest),
  };
}

function pickLatestRelease(releases, variant) {
  let best = null;
  for (const release of Array.isArray(releases) ? releases : []) {
    const picked = selectReleaseAssets(release, variant);
    if (picked && (!best || picked.build > best.build)) best = picked;
  }
  return best;
}

// { active, previous, pendingVerification, installed, lastRollback } or
// null when the file is missing or unreadable -- callers then behave
// exactly as before this feature existed.
function readActivePointer(toolsDir, fs = defaultFs) {
  try {
    const pointer = JSON.parse(fs.readFileSync(path.join(toolsDir, POINTER_FILE), "utf8"));
    if (!pointer || typeof pointer.active !== "string" || !pointer.active) return null;
    return {
      active: pointer.active,
      previous: typeof pointer.previous === "string" && pointer.previous ? pointer.previous : null,
      pendingVerification: pointer.pendingVerification === true,
      installed: Array.isArray(pointer.installed) ? pointer.installed.filter((d) => typeof d === "string") : [],
      lastRollback: pointer.lastRollback || null,
      ...(Number.isSafeInteger(pointer.highWater) ? { highWater: pointer.highWater } : {}),
    };
  } catch (e) {
    return null;
  }
}

// Temp file + rename: a reader sees the old pointer or the new one, never
// a half-written file (fs.renameSync replaces an existing file on Windows).
function writeActivePointer(toolsDir, pointer, fs = defaultFs) {
  const file = path.join(toolsDir, POINTER_FILE);
  atomicWrite(file, JSON.stringify(pointer, null, 2), fs);
}

function swapBuilds(pointer) {
  return { ...pointer, active: pointer.previous, previous: pointer.active, pendingVerification: false, lastRollback: null };
}

// The pointer to switch to after llama-server failed to start, or null
// when there's nothing to roll back: only a build an update just switched
// to (pendingVerification) is ever rolled back automatically.
function rollbackPointer(pointer, reason, at) {
  if (!pointer?.pendingVerification || !pointer.previous) return null;
  return { ...swapBuilds(pointer), lastRollback: { from: pointer.active, to: pointer.previous, reason, at } };
}

function samePath(a, b) {
  if (process.platform === "win32" || /^[a-z]:[\\/]/i.test(a)) {
    return path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase();
  }
  return path.resolve(a) === path.resolve(b);
}

// Keep the active and previous builds; only folders Mana itself installed
// under toolsDir or its managed builds directory are candidates, except ones
// LLAMA_SERVER_BIN/LLAMA_BIN points into (the user's hand-installed build).
function buildsToPrune(pointer, toolsDir, protectedDirs = []) {
  const keep = [pointer.active, pointer.previous, ...protectedDirs].filter(Boolean);
  return pointer.installed.filter(
    (dir) => (samePath(path.dirname(dir), toolsDir) || samePath(path.dirname(dir), path.join(toolsDir, ".builds"))) &&
      parseBuildFolder(dir) && !keep.some((k) => samePath(k, dir)),
  );
}

// Called by llama-server-runtime.js after it spawned llama-server from
// binDir: a clean start confirms an update-installed build, a failed one
// rolls it back. A start that ran some other build (the pointer changed
// mid-start, or its folder lost llama-server.exe) proves nothing either
// way. Returns the pointer written, or null when nothing changed.
function settleActiveBuild(toolsDir, fs, binDir, startError, now = () => new Date().toISOString()) {
  if (!readActivePointer(toolsDir, fs)?.pendingVerification) return null;
  return withActivationLock(toolsDir, fs, () => {
    const pointer = readActivePointer(toolsDir, fs);
    if (!pointer?.pendingVerification) return null;
    if (!samePath(binDir, pointer.active)) return null;
    const next = startError
      ? rollbackPointer(pointer, String(startError.message || startError).slice(0, 500), now())
      : { ...pointer, pendingVerification: false };
    if (!next) return null;
    writeActivePointer(toolsDir, next, fs);
    return next;
  });
}

function defaultRunVersion(bin, args = ["--version"]) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { windowsHide: true, timeout: 30000, cwd: path.dirname(bin) }, (error, stdout, stderr) =>
      error
        ? reject(new Error(`llama-server --version failed: ${error.message}`))
        : resolve(`${stdout}${stderr}`.trim()),
    );
  });
}

function createLlamaBuildManager(options = {}) {
  const env = options.env || process.env;
  const fs = options.fs || defaultFs;
  const fetchImpl = options.fetch || globalThis.fetch;
  const toolsDir = options.toolsDir || path.resolve(__dirname, "..", "tools", "llama");
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const serverBin = resolveBinaryName("llama-server", platform);
  const extractArchive = options.extractZip || extractBackendArchive;
  const runVersion = options.runVersion || defaultRunVersion;
  const findLlamaServerBin = options.findLlamaServerBin;
  const stopServer = options.stopServer || (() => {});
  let job = null; // { state: "running" | "done" | "failed", tag, step, error }

  function protectedDirs() {
    return [env.LLAMA_SERVER_BIN, env.LLAMA_BIN].filter(Boolean).map((bin) => path.dirname(bin));
  }

  function currentBuild() {
    const dir = path.dirname(findLlamaServerBin());
    const parsed = parseBuildFolder(dir);
    if (!parsed) {
      throw codedError(
        `Can't tell which llama.cpp build is active from its folder name (${dir}); updates need a llama-bNNNNN-bin-... folder.`,
        "unknown_variant",
      );
    }
    return { dir, ...parsed };
  }

  function getStatus() {
    let current = null;
    let currentError = null;
    try {
      current = currentBuild();
    } catch (e) {
      currentError = e.message;
    }
    const pointer = readActivePointer(toolsDir, fs);
    return {
      current,
      currentError,
      previous: pointer?.previous || null,
      lastRollback: pointer?.lastRollback || null,
      job,
    };
  }

  async function checkVariant(variant) {
    if (typeof variant !== "string" || !/^bin-[a-z0-9.-]+$/.test(variant)) {
      throw codedError("A llama.cpp release variant is required.", "invalid_variant");
    }
    const platformName = { darwin: "macos", win32: "win", linux: "ubuntu" }[platform];
    const assetArch = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : null;
    if (!platformName || !assetArch || !variant.startsWith(`bin-${platformName}-`) ||
        !variant.endsWith(`-${assetArch}`)) {
      throw codedError(`Unsupported llama.cpp variant for ${platform}/${arch}: ${variant}.`, "invalid_variant");
    }
    if (variant === "bin-macos-arm64") return { variant, latest: selectReleaseAssets(MACOS_RELEASE, variant) };
    const response = await fetchImpl(RELEASES_URL, { headers: GITHUB_HEADERS, signal: AbortSignal.timeout(15000) });
    if (!response.ok) {
      throw new Error(`GitHub releases request failed: HTTP ${response.status}`);
    }
    const latest = pickLatestRelease(await response.json(), variant);
    if (!latest) {
      throw new Error(`No recent llama.cpp release has a ${variant} build.`);
    }
    return { variant, latest };
  }

  async function check() {
    const current = currentBuild();
    const { latest } = await checkVariant(current.variant);
    return { current, latest, updateAvailable: latest.build > current.build };
  }

  // Streams to disk while hashing, so a ~400MB zip is never held in memory.
  async function download(url, dest, onProgress, maxBytes) {
    if (new URL(url).protocol !== "https:") throw new Error("llama.cpp releases must use HTTPS");
    const response = await fetchImpl(url, {
      headers: GITHUB_HEADERS,
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    if (!response.ok || !response.body) {
      throw new Error(`Download failed: HTTP ${response.status} for ${url}`);
    }
    const hash = crypto.createHash("sha256");
    // #1124: bytes so far, for the Background tasks panel's progress bar.
    const progress = { done: 0, total: Number(response.headers?.get?.("content-length")) || null, since: Date.now() };
    if (job) job.download = progress;
    await pipeline(
      Readable.fromWeb(response.body),
      async function* (source) {
        for await (const chunk of source) {
          hash.update(chunk);
          progress.done += chunk.length;
          if (progress.done > maxBytes) throw new Error("llama.cpp download exceeded its published size");
          if (typeof onProgress === "function") {
            onProgress({ ...progress, step: job?.step || null });
          }
          yield chunk;
        }
      },
      fs.createWriteStream(dest),
    );
    return `sha256:${hash.digest("hex")}`;
  }

  async function install(current, latest, target, onProgress) {
    const staging = makeStaging(toolsDir, fs);
    const candidate = path.join(staging, "payload");
    try {
      const archives = [];
      for (const asset of latest.assets) {
        if (!/^sha256:[a-f0-9]{64}$/.test(asset.digest || "")) {
          throw codedError(`Missing SHA-256 for ${asset.name}.`, "digest_missing");
        }
        if (!Number.isSafeInteger(asset.size) || asset.size <= 0) throw new Error("Invalid release asset size");
        job.step = `Downloading ${asset.name}`;
        onProgress?.({ done: 0, total: asset.size, step: job.step });
        const archive = path.join(staging, asset.name);
        const actual = await download(asset.url, archive, onProgress, asset.size);
        if (actual !== asset.digest) {
          throw new Error(`Checksum mismatch for ${asset.name}: expected ${asset.digest}, got ${actual}. Nothing was installed.`);
        }
        archives.push(archive);
        job.download = null;
      }
      for (const archive of archives) {
        job.step = `Extracting ${path.basename(archive)}`;
        onProgress?.({ step: job.step });
        const prefix = archive.endsWith(".tar.gz") ? `llama-${latest.tag}` : undefined;
        await extractArchive(archive, candidate, { prefix });
      }
      job.step = "Testing llama-server";
      onProgress?.({ step: job.step });
      await runVersion(path.join(candidate, serverBin));
      if (platform === "darwin" && arch === "arm64") {
        const devices = await runVersion(path.join(candidate, serverBin), ["--list-devices"]);
        if (!/(?:MTL|Metal)\d*:/i.test(devices)) throw new Error("llama-server did not report a Metal device");
      }

      withActivationLock(toolsDir, fs, () => {
        const pointer = readActivePointer(toolsDir, fs);
        if (latest.build < (pointer?.highWater || 0)) {
          throw codedError("Refusing to activate an older llama.cpp build.", "downgrade");
        }
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        // Incomplete installs are never discovered as runtime candidates. If a
        // process died after publishing a directory but before activating it,
        // replace that unreferenced generation with these freshly verified bytes.
        if (fs.existsSync(target)) {
          if (pointer?.installed.includes(target) || pointer?.active === target || pointer?.previous === target) {
            throw codedError(`${latest.folder} is already installed; use Roll back to switch to it.`, "exists");
          }
          fs.rmSync(target, { recursive: true, force: true });
        }
        syncDirectory(candidate, fs);
        fs.renameSync(candidate, target);
        syncDirectory(path.dirname(target), fs);
        const oldActive = pointer?.active;
        const previous = oldActive && fs.existsSync(path.join(oldActive, serverBin)) ? oldActive : current?.dir;
        const next = {
          active: target,
          previous: previous || null,
          pendingVerification: true,
          installed: [...new Set([...(pointer?.installed || []), target])],
          highWater: latest.build,
          lastRollback: null,
        };
        try {
          writeActivePointer(toolsDir, next, fs);
        } catch (error) {
          fs.rmSync(target, { recursive: true, force: true });
          throw error;
        }
        // Deletion follows activation, so a failed commit cannot prune the
        // old pointer's rollback target. Retention is best-effort.
        for (const dir of buildsToPrune(next, toolsDir, protectedDirs())) {
          try {
            fs.rmSync(dir, { recursive: true, force: true });
            next.installed = next.installed.filter((d) => d !== dir);
          } catch (error) {
            console.warn(`llama.cpp update: could not prune ${dir}: ${error.message}`);
          }
        }
        try {
          writeActivePointer(toolsDir, next, fs);
        } catch (error) {
          console.warn(`llama.cpp update: could not record retention: ${error.message}`);
        }
      });
      stopServer();
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  // Only ever runs on an explicit user request (the Model tab's Update
  // button); nothing here schedules downloads on its own.
  async function startUpdate() {
    if (job?.state === "running") throw codedError("A llama.cpp update is already running.", "busy");
    job = { state: "running", tag: null, step: "Checking for update", error: null };
    let checked;
    try {
      checked = await check();
      if (!checked.updateAvailable) {
        throw codedError(`Already on the newest build (b${checked.current.build}).`, "up_to_date");
      }
      if (checked.latest.build < (readActivePointer(toolsDir, fs)?.highWater || 0)) {
        throw codedError("Refusing to install an older llama.cpp build.", "downgrade");
      }
      if (!checked.latest.digestAvailable) {
        throw codedError(
          `${checked.latest.tag} has no published SHA-256 digest, so the download can't be verified.`,
          "digest_missing",
        );
      }
    } catch (e) {
      job = null;
      throw e;
    }
    const { current, latest } = checked;
    job.tag = latest.tag;
    install(current, latest, path.join(toolsDir, ".builds", latest.folder)).then(
      () => {
        job = { state: "done", tag: latest.tag, step: `Switched to ${latest.tag}`, error: null };
      },
      (e) => {
        console.warn(`llama.cpp update to ${latest.tag} failed: ${e.message}`);
        job = { state: "failed", tag: latest.tag, step: null, error: e.message };
      },
    );
    return { started: true, tag: latest.tag };
  }

  async function installVariant(variant, { onProgress } = {}) {
    if (job?.state === "running") throw codedError("A llama.cpp install or update is already running.", "busy");
    job = { state: "running", tag: null, step: "Checking for latest release", error: null };
    let checked;
    try {
      checked = await checkVariant(variant);
      if (!checked.latest.digestAvailable) {
        throw codedError(
          `${checked.latest.tag} has no published SHA-256 digest, so the download can't be verified.`,
          "digest_missing",
        );
      }
    } catch (e) {
      job = null;
      throw e;
    }

    const { latest } = checked;
    const target = path.join(toolsDir, ".builds", latest.folder);
    job.tag = latest.tag;
    let current = null;
    try {
      current = currentBuild();
    } catch (e) {
      current = null;
    }

    try {
      const pointer = readActivePointer(toolsDir, fs);
      if (latest.build < Math.max(pointer?.highWater || 0, current?.build || 0)) {
        throw codedError("Refusing to install an older llama.cpp build.", "downgrade");
      }
      if (pointer?.active !== target || !fs.existsSync(path.join(target, serverBin))) {
        await install(current, latest, target, onProgress);
      }
      job = { state: "done", tag: latest.tag, step: `Installed ${latest.tag}`, error: null };
      return {
        ok: true,
        tag: latest.tag,
        build: latest.build,
        variant,
        folder: latest.folder,
        dir: target,
        binPath: path.join(target, serverBin),
      };
    } catch (e) {
      job = { state: "failed", tag: latest.tag, step: null, error: e.message };
      throw e;
    }
  }

  function rollback() {
    if (job?.state === "running") throw codedError("A llama.cpp update is still running.", "busy");
    if (!readActivePointer(toolsDir, fs)?.previous) {
      throw codedError("There is no previous llama.cpp build to roll back to.", "no_previous");
    }
    withActivationLock(toolsDir, fs, () => {
      const pointer = readActivePointer(toolsDir, fs);
      if (!pointer?.previous) throw codedError("There is no previous llama.cpp build to roll back to.", "no_previous");
      if (!fs.existsSync(path.join(pointer.previous, serverBin))) {
        throw codedError(`The previous build is gone (${pointer.previous}).`, "no_previous");
      }
      writeActivePointer(toolsDir, swapBuilds(pointer), fs);
    });
    stopServer();
    return getStatus();
  }

  return { getStatus, check, checkVariant, startUpdate, installVariant, rollback };
}

module.exports = {
  GITHUB_HEADERS,
  RELEASES_URL,
  buildsToPrune,
  createLlamaBuildManager,
  parseBuildFolder,
  pickLatestRelease,
  readActivePointer,
  rollbackPointer,
  selectReleaseAssets,
  settleActiveBuild,
  writeActivePointer,
};
