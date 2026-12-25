const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const { promisify } = require("node:util");

// Aether streams experts and includes KV in its device budget. Allow 20%
// driver overhead and reserve host working space in addition to expert RAM.
// The 512 MiB working allowance reflects the guarded 35B run. A single
// mandatory pinned slot plus router storage exceeded a 1 MiB budget.
function aetherEstimate(vram, ram) {
  if (![vram, ram].every(n => Number.isSafeInteger(n) && n > 0 && n <= 2147483647)) {
    throw Object.assign(new Error("Aether requires bounded RAM and VRAM budgets"), {
      code: "RESOURCE_ESTIMATE_REQUIRED",
    });
  }
  return { ramMb: Math.max(4, ram) + 512, vramMb: Math.ceil(vram * 1.2) };
}

function windowsListenerPid(output, port) {
  // A listening TCP row has an unspecified remote endpoint. Avoid depending
  // on localized state names. Reject competing / wildcard listeners.
  const rows = output.split(/\r?\n/).map(line => line.trim().split(/\s+/))
    .filter(([protocol, local, remote]) => protocol === "TCP" && remote === "0.0.0.0:0" &&
      (local === "127.0.0.1:" + port || local === "0.0.0.0:" + port));
  if (rows.length !== 1 || rows[0][1] !== "127.0.0.1:" + port || rows[0].length !== 5) return null;
  return Number(rows[0][4]);
}

async function ownsAetherListener(pid, port) {
  if (process.platform === "win32") {
    const netstat = path.join(process.env.SystemRoot, "System32", "netstat.exe");
    const { stdout } = await promisify(execFile)(netstat, ["-ano", "-p", "tcp"],
      { windowsHide: true, timeout: 3000, maxBuffer: 4 * 1024 * 1024 });
    return windowsListenerPid(stdout, port) === pid;
  }
  if (process.platform !== "linux") return false;
  const endpoint = port.toString(16).toUpperCase().padStart(4, "0");
  const table = await fs.readFile("/proc/net/tcp", "utf8");
  const matches = table.split("\n").map(line => line.trim().split(/\s+/))
    .filter(row => row[3] === "0A" && ["0100007F:" + endpoint, "00000000:" + endpoint].includes(row[1]));
  if (matches.length !== 1 || !matches[0][1].startsWith("0100007F:") || !Number(matches[0][9])) return false;
  const dir = "/proc/" + pid + "/fd";
  for (const fd of await fs.readdir(dir)) {
    const target = await fs.readlink(path.join(dir, fd)).catch(() => null);
    if (target === "socket:[" + matches[0][9] + "]") return true;
  }
  return false;
}

module.exports = { aetherEstimate, ownsAetherListener, windowsListenerPid };
