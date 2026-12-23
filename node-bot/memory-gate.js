// #1596: the memory gate -- which memory scope is on right now.
//
//   private  everything Mana remembers can reach the prompt (the default)
//   public   "stream safe": only facts marked public reach the prompt, the
//            background memory digest stays out, and of the current
//            session only what was said since the gate engaged (the
//            mid-session lock, acp-memory-store.js's sessionInScope)
//
// The scope follows a mode the user picks:
//   auto     public while capture software is running (OBS, Streamlabs,
//            XSplit...) or another part of Mana reports a live capture
//            (setSignal: screen share, recording, a Spout output...)
//   public   stream safe until switched back
//   private  never stream safe -- but only while nothing new starts
//            capturing: a capture app or signal that wasn't there when the
//            user chose private drops the override back to auto, so OBS
//            opened later still engages the gate
//
// Fails closed: an error asking the gate is read as public by its callers.
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { factVisibility } = require("./acp-memory-store");

const MODES = ["auto", "public", "private"];

// Process names (lowercase) that mean the screen may be going out live or
// to a recording. MANA_STREAM_SAFE_APPS replaces the list. Always-running
// tray tools (ShareX, Game Bar) are left out: they'd hold the gate on all
// day without anything being captured.
const DEFAULT_CAPTURE_APPS = [
  "obs64.exe",
  "obs32.exe",
  "obs",
  "streamlabs obs.exe",
  "streamlabs desktop.exe",
  "xsplit.core.exe",
  "twitchstudio.exe",
  "bdcam.exe",
];

const DEFAULT_POLL_MS = 5000;
const LIST_TIMEOUT_MS = 5000;

function captureAppsFromEnv(env = process.env) {
  if (env.MANA_STREAM_SAFE_APPS === undefined) return DEFAULT_CAPTURE_APPS;
  return String(env.MANA_STREAM_SAFE_APPS)
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

// The running processes' names, lowercase. tasklist on Windows (where the
// v2 desktop app runs node-bot), ps elsewhere (development, tests by hand).
function listProcessNames({ platform = process.platform, execFileFn = execFile } = {}) {
  const [cmd, args] =
    platform === "win32" ? ["tasklist", ["/FO", "CSV", "/NH"]] : ["ps", ["-A", "-o", "comm="]];
  return new Promise((resolve, reject) => {
    execFileFn(cmd, args, { timeout: LIST_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      const names = parseProcessList(String(stdout || ""), platform);
      if (!names.length) return reject(new Error("No processes could be read"));
      resolve(names);
    });
  });
}

function parseProcessList(stdout, platform = process.platform) {
  const names = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (platform === "win32") {
      // "obs64.exe","1234","Console","1","123,456 K"
      const match = /^"([^"]*)"/.exec(line.trim());
      if (match) names.push(match[1].toLowerCase());
    } else {
      names.push(path.basename(line.trim()).toLowerCase());
    }
  }
  return names;
}

// options.listProcesses: () => Promise<string[]> (tests pass a fake).
// options.now: () => ISO string. options.pollMs: 0 turns polling off.
// options.statePath: where the chosen mode is kept across restarts
// (optional; without it every start is auto). options.captureApps,
// options.log.
function createMemoryGate(options = {}) {
  const listProcesses = options.listProcesses || (() => listProcessNames());
  const now = options.now || (() => new Date().toISOString());
  const pollMs = options.pollMs ?? (Number(process.env.MANA_STREAM_SAFE_POLL_MS) || DEFAULT_POLL_MS);
  const autoDetect = options.autoDetect ?? process.env.MANA_STREAM_SAFE_AUTO !== "0";
  const captureApps = new Set((options.captureApps || captureAppsFromEnv()).map((n) => String(n).toLowerCase()));
  const statePath = options.statePath || null;
  const log = options.log || ((msg) => console.log(`[memory-gate] ${msg}`));

  let mode = "auto";
  let detectedApps = new Set();
  const signals = new Map(); // name -> { since }
  let overrideBaseline = null; // capture sources present when "private" was chosen
  let engagedAt = null;
  let scopeController = new AbortController();
  let detectionUnknown = false;
  let lastScope = "private";
  let timer = null;
  let activeScan = null;
  let listFailedLogged = false;
  const listeners = new Set();

  if (statePath) {
    try {
      const saved = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (MODES.includes(saved?.mode)) mode = saved.mode;
      if (mode === "private") overrideBaseline = new Set(saved.overrideBaseline || []);
    } catch {
      // No saved mode yet.
    }
  }

  function persist() {
    if (!statePath) return;
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(
        statePath,
        JSON.stringify({ mode, ...(overrideBaseline ? { overrideBaseline: [...overrideBaseline] } : {}) }, null, 2),
      );
    } catch (e) {
      log(`couldn't save the memory scope mode: ${e?.message || e}`);
    }
  }

  function captureSources() {
    return new Set([...detectedApps].map((a) => `app:${a}`).concat([...signals.keys()].map((s) => `signal:${s}`)));
  }

  // The scope as it stands, and why. Also drops a stale "private" override.
  function evaluate() {
    const sources = captureSources();
    // An override requires uninterrupted observation of exactly these sources.
    if (overrideBaseline && (detectionUnknown || sources.size !== overrideBaseline.size ||
        [...sources].some((source) => !overrideBaseline.has(source)))) {
      log("capture sources changed or became unknown: back to auto");
      mode = "auto";
      overrideBaseline = null;
      persist();
    }
    let scope = "private";
    const reasons = [];
    if (mode === "public") {
      scope = "public";
      reasons.push("switched on by you");
    } else if (autoDetect && detectionUnknown) {
      scope = "public";
      reasons.push("capture status unknown");
    } else if (mode === "auto" && sources.size) {
      scope = "public";
      for (const app of detectedApps) reasons.push(`${app} is running`);
      for (const name of signals.keys()) reasons.push(`${name} is active`);
    } else if (mode === "private" && sources.size) {
      reasons.push("switched off by you");
    }
    return { scope, reasons };
  }

  function refresh() {
    const { scope, reasons } = evaluate();
    if (scope !== lastScope) {
      engagedAt = scope === "public" ? now() : null;
      lastScope = scope;
      // A turn built under the old scope must never resume, even after a quick unlock.
      const previous = scopeController;
      scopeController = new AbortController();
      previous.abort(new DOMException("Memory scope changed", "AbortError"));
      log(scope === "public" ? `stream-safe on (${reasons.join(", ")})` : "stream-safe off");
      const status = getStatus();
      for (const listener of listeners) {
        try {
          listener(status);
        } catch (e) {
          log(`scope listener failed: ${e?.message || e}`);
        }
      }
    }
    return scope;
  }

  function isPublic() {
    return refresh() === "public";
  }

  function getEngagedAt() {
    refresh();
    return engagedAt;
  }

  function getStatus() {
    const { scope, reasons } = evaluate();
    return {
      scope,
      mode,
      reasons,
      engagedAt: scope === "public" ? engagedAt : null,
      detectedApps: [...detectedApps].sort(),
      signals: [...signals.keys()].sort(),
      autoDetect,
    };
  }

  function setMode(next) {
    const clean = String(next || "").trim().toLowerCase();
    if (!MODES.includes(clean)) throw new Error(`mode must be one of ${MODES.join(", ")}`);
    mode = clean;
    overrideBaseline = clean === "private" ? captureSources() : null;
    persist();
    refresh();
    return getStatus();
  }

  // Another part of Mana reporting a capture of its own: a screen share, a
  // recording, the Spout output (#705). active=false ends it.
  function setSignal(name, active) {
    const clean = String(name || "").trim().toLowerCase().slice(0, 60);
    if (!clean) throw new Error("signal name is required");
    if (active) {
      if (!signals.has(clean)) signals.set(clean, { since: now() });
    } else {
      signals.delete(clean);
    }
    refresh();
    return getStatus();
  }

  // The foreground report (foreground.js) names the app in front: a
  // capture app there is running, whatever the last poll saw.
  function reportForeground(app) {
    const name = String(app || "").trim().toLowerCase();
    if (autoDetect && captureApps.has(name)) {
      // A sighting supplements a pending snapshot. It cannot invalidate
      // a failure or hide another recorder discovered by that scan.
      activeScan?.foreground.add(name);
      detectedApps.add(name);
      refresh();
    }
  }

  async function scanProcesses(foreground) {
    try {
      const names = await listProcesses();
      const listed = names.map((n) => String(n).toLowerCase()).filter((n) => captureApps.has(n));
      detectedApps = new Set([...listed, ...foreground]);
      detectionUnknown = false;
      listFailedLogged = false;
    } catch (e) {
      detectionUnknown = true;
      if (!listFailedLogged) log(`couldn't list running apps: ${e?.message || e}`);
      listFailedLogged = true;
    }
    refresh();
    return getStatus();
  }

  function poll() {
    if (!autoDetect) return Promise.resolve(getStatus());
    // Join the outstanding scan instead of superseding it on each tick.
    if (!activeScan) {
      activeScan = { foreground: new Set() };
      activeScan.result = scanProcesses(activeScan.foreground).finally(() => {
        activeScan = null;
      });
    }
    return activeScan.result;
  }

  function start() {
    if (timer || !autoDetect || !pollMs) return;
    detectionUnknown = true;
    refresh();
    poll();
    timer = setInterval(poll, pollMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  function onChange(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  // Facts this scope may show: all of them in private scope, only the
  // public ones in public scope. For readers outside the memory store
  // (briefings, memory questions) -- the store filters its own recall.
  function filterFacts(facts) {
    if (!isPublic()) return facts;
    return (facts || []).filter((fact) => factVisibility(fact) === "public");
  }

  refresh();
  return {
    scopeSignal: () => scopeController.signal,
    isPublic,
    engagedAt: getEngagedAt,
    getStatus,
    setMode,
    setSignal,
    reportForeground,
    poll,
    start,
    stop,
    onChange,
    filterFacts,
  };
}

// For readers given an optional gate: no gate means private scope.
function gateIsPublic(gate) {
  if (!gate) return false;
  try {
    return Boolean(gate.isPublic());
  } catch {
    return true;
  }
}

module.exports = {
  MODES,
  DEFAULT_CAPTURE_APPS,
  createMemoryGate,
  gateIsPublic,
  listProcessNames,
  parseProcessList,
  captureAppsFromEnv,
};
