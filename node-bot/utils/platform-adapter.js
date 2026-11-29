const os = require("node:os");
const path = require("node:path");
const { execFile, spawnSync } = require("node:child_process");
const { promisify } = require("node:util");

const execute = promisify(execFile);

function resolveBinaryName(baseName, platform = process.platform) {
  const clean = String(baseName || "").replace(/\.exe$/i, "");
  return platform === "win32" ? `${clean}.exe` : clean;
}

function resolveBrowserCandidates(platform = process.platform, env = process.env) {
  const candidates = [];
  if (env.MANA_BROWSER_EXECUTABLE_PATH) {
    candidates.push(env.MANA_BROWSER_EXECUTABLE_PATH);
  }
  if (platform === "win32") {
    candidates.push(
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    );
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
      "/usr/bin/microsoft-edge",
      "/usr/bin/brave-browser",
    );
  }
  return candidates;
}

function resolveBrowserExecutable(env = process.env, fsLike = require("node:fs"), platform = process.platform) {
  if (env.MANA_BROWSER_EXECUTABLE_PATH) {
    return env.MANA_BROWSER_EXECUTABLE_PATH;
  }
  const candidates = resolveBrowserCandidates(platform, env);
  return candidates.find((p) => p && fsLike.existsSync(p)) || null;
}

function detectCrossPlatformBackend({
  runSync = spawnSync,
  platform = process.platform,
  arch = process.arch,
  memory = os,
} = {}) {
  const opts = { encoding: "utf8", timeout: 2500, windowsHide: true };

  // 1. NVIDIA CUDA (Windows / Linux)
  if (platform !== "darwin") {
    try {
      const nv = runSync(
        "nvidia-smi",
        ["--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"],
        opts,
      );
      if (nv.status === 0 && String(nv.stdout || "").trim()) {
        const parts = String(nv.stdout).trim().split(/\r?\n/)[0].split(",").map((s) => s.trim());
        const totalMb = Number(parts[1]);
        const freeMb = Number(parts[2]);
        return {
          backend: "cuda",
          gpuName: parts[0] || "NVIDIA GPU",
          vramTotalMb: Number.isFinite(totalMb) ? totalMb : null,
          vramFreeMb: Number.isFinite(freeMb) ? freeMb : null,
          unifiedMemory: false,
        };
      }
    } catch {}
  }

  // 2. Apple Silicon / macOS Metal
  if (platform === "darwin") {
    const totalMb = Math.round(memory.totalmem() / 1048576);
    const freeMb = Math.round(memory.freemem() / 1048576);
    const isArm = arch === "arm64";
    const usable = isArm ? Math.round(totalMb * 0.75) : Math.round(totalMb * 0.5);
    return {
      backend: "metal",
      gpuName: isArm ? "Apple Silicon (Metal Unified)" : "macOS Metal GPU",
      vramTotalMb: usable,
      vramFreeMb: Math.min(freeMb, usable),
      unifiedMemory: isArm,
    };
  }

  // 3. AMD ROCm (Linux / Windows)
  try {
    const rocm = runSync("rocm-smi", ["--showproductname"], opts);
    if (rocm.status === 0) {
      return {
        backend: "rocm",
        gpuName: "AMD Radeon / Instinct (ROCm)",
        vramTotalMb: null,
        vramFreeMb: null,
        unifiedMemory: false,
      };
    }
  } catch {}

  // 4. Vulkan check (vulkaninfo --summary)
  try {
    const vk = runSync("vulkaninfo", ["--summary"], opts);
    if (vk.status === 0 && /GPU\d+|deviceName/i.test(String(vk.stdout || ""))) {
      return {
        backend: "vulkan",
        gpuName: "Vulkan Compatible GPU",
        vramTotalMb: null,
        vramFreeMb: null,
        unifiedMemory: false,
      };
    }
  } catch {}

  return {
    backend: "cpu",
    gpuName: null,
    vramTotalMb: 0,
    vramFreeMb: 0,
    unifiedMemory: false,
  };
}

async function readProcessRamByPid(pids, { run = execute, platform = process.platform, env = process.env } = {}) {
  const result = new Map();
  if (!pids.length) return result;
  const options = { windowsHide: true, timeout: 3000, maxBuffer: 1024 * 1024 };

  if (platform === "win32") {
    try {
      const powershell = path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const { stdout } = await run(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `@(Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue | Select-Object Id,WorkingSet64) | ConvertTo-Json -Compress`,
        ],
        options,
      );
      const parsed = JSON.parse(stdout);
      for (const proc of Array.isArray(parsed) ? parsed : [parsed]) {
        if (Number.isFinite(proc?.WorkingSet64) && proc.WorkingSet64 >= 0) {
          result.set(proc.Id, proc.WorkingSet64 / 1048576);
        }
      }
    } catch {}
    return result;
  }

  // POSIX (macOS / Linux): `ps -o pid=,rss= -p <csv>` returns RSS in KiB
  try {
    const { stdout } = await run("ps", ["-o", "pid=,rss=", "-p", pids.join(",")], options);
    for (const line of String(stdout || "").trim().split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (m) {
        result.set(Number(m[1]), Number(m[2]) / 1024);
      }
    }
  } catch {}
  return result;
}

async function listRunningProcessNames({ run = execute, platform = process.platform } = {}) {
  const options = { windowsHide: true, timeout: 3000, maxBuffer: 2 * 1024 * 1024 };
  if (platform === "win32") {
    const { stdout } = await run("tasklist", ["/NH", "/FO", "CSV"], options);
    return String(stdout || "")
      .split(/\r?\n/)
      .map((l) => l.match(/^"([^"]+)"/)?.[1])
      .filter(Boolean);
  }
  const { stdout } = await run("ps", ["-A", "-o", "comm="], options);
  return String(stdout || "")
    .split(/\r?\n/)
    .map((l) => path.basename(l.trim()))
    .filter(Boolean);
}

function readUnixKeyringSecret(target, { platform = process.platform, runSync = spawnSync } = {}) {
  const cleanTarget = String(target || "").trim();
  if (!cleanTarget) return null;
  if (platform === "darwin") {
    const res = runSync("security", ["find-generic-password", "-s", "Mana", "-a", cleanTarget, "-w"], {
      encoding: "utf8",
      timeout: 10000,
    });
    return res.status === 0 ? String(res.stdout || "").replace(/\r?\n$/, "") : null;
  }
  if (platform === "linux") {
    const res = runSync("secret-tool", ["lookup", "service", "Mana", "account", cleanTarget], {
      encoding: "utf8",
      timeout: 10000,
    });
    return res.status === 0 ? String(res.stdout || "").replace(/\r?\n$/, "") : null;
  }
  return null;
}

module.exports = {
  resolveBinaryName,
  resolveBrowserCandidates,
  resolveBrowserExecutable,
  detectCrossPlatformBackend,
  readProcessRamByPid,
  listRunningProcessNames,
  readUnixKeyringSecret,
};
