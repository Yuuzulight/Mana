// Arcana (Yuuzulight/Arcana, Obscura inside) as Mana's own browser: run its
// `serve` CDP endpoint and attach Playwright to it, so the session code in
// browser-automation.js reads and acts on it as on any Chromium. Headless
// only -- Take over still opens Edge (index.js).
const domShim = require("./arcana-dom-shim");
const fs = require("fs");
const net = require("net");
const path = require("path");
const http = require("http");
const { createInterface } = require("node:readline");
const { spawn, execFile } = require("child_process");
const { API_VERSION, ArcanaPageApiClient } = require("./arcana-page-api-client");

// What tools/install-arcana.ps1 publishes.
const ARCANA_RUNTIME = path.resolve(__dirname, "../../node-bot/runtime/arcana");
const INSTALLED_MANIFEST = path.resolve(__dirname, "../../node-bot/runtime/arcana/arcana-install.json");
const ARCANA_PIN = path.resolve(__dirname, "../../tools/arcana.lock.json");
const READY_TIMEOUT_MS = 15000;

// Explicit CLI/build overrides remain useful for development. The ordinary
// production path accepts only the installed artifact whose manifest agrees
// with this checkout's lock file; never silently run an unpinned local build.
function resolveCli(env, fsLike = fs, paths = {}) {
  const installedCli = paths.installedCli || ["Arcana.Cli.exe", "Arcana.Cli.dll"]
    .map(name => path.join(ARCANA_RUNTIME, name))
    .find(file => fsLike.existsSync(file));
  const installedManifest = paths.installedManifest || INSTALLED_MANIFEST;
  const arcanaPin = paths.arcanaPin || ARCANA_PIN;
  if (env.MANA_ARCANA_CLI) return fsLike.existsSync(env.MANA_ARCANA_CLI) ? env.MANA_ARCANA_CLI : null;
  if (env.MANA_ARCANA_DIR) {
    const bin = path.join(env.MANA_ARCANA_DIR, "src", "Arcana.Cli", "bin");
    for (const config of ["Release", "Debug"]) {
      const dll = path.join(bin, config, "net10.0", "Arcana.Cli.dll");
      if (fsLike.existsSync(dll)) return dll;
    }
    return null;
  }

  if (!installedCli || !fsLike.existsSync(installedCli) || !fsLike.existsSync(installedManifest) || !fsLike.existsSync(arcanaPin)) return null;
  try {
    const installed = JSON.parse(fsLike.readFileSync(installedManifest, "utf8"));
    const pinned = JSON.parse(fsLike.readFileSync(arcanaPin, "utf8"));
    if (!installed || !pinned || installed.repository !== pinned.repository || installed.commit !== pinned.commit || installed.engineVersion !== pinned.engineVersion) return null;
    return installedCli;
  } catch {
    return null;
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function versionUp(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/json/version", timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => req.destroy());
  });
}

// The process and its worker children: a plain kill() leaves the worker.
function killTree(child) {
  return new Promise((resolve) => {
    if (!child.pid || child.exitCode !== null) return resolve();
    execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, timeout: 5000 }, (error) => {
      // Arcana's job object owns the content workers if taskkill is unavailable.
      if (error && child.exitCode === null) child.kill();
      resolve();
    });
  });
}

// Starts `Arcana.Cli serve` on a free loopback port and returns
// { endpoint, stop }. Private-network pages stay off (Arcana's default), so
// a page can't reach Mana's own services. storageDir keeps local storage.
async function startArcana(env, { storageDir, spawnFn = spawn } = {}) {
  const cli = resolveCli(env);
  if (!cli) throw new Error("The pinned Arcana install isn't available -- run tools/install-arcana.ps1, or explicitly set MANA_ARCANA_CLI or MANA_ARCANA_DIR for development");
  const port = await freePort();
  // --arcana-parent-pid: Arcana stops itself if this process dies without cleaning up.
  const args = [cli, "serve", `--port=${port}`, "--quiet", `--arcana-parent-pid=${process.pid}`];
  if (storageDir) {
    fs.mkdirSync(storageDir, { recursive: true });
    args.push(`--storage-dir=${storageDir}`);
  }
  // Off unless asked for: a page must not reach Mana's own services.
  if (env.MANA_ARCANA_ALLOW_PRIVATE_NETWORK === "1") args.push("--allow-private-network");
  // Putting a file into a page needs the engine allowed to read it. The engine's port refuses any
  // connection that carries a browser Origin or a rebound host, and the upload tool only takes a file
  // the user offered. MANA_ARCANA_FILE_ACCESS=0 turns it off.
  if (env.MANA_ARCANA_FILE_ACCESS !== "0") args.push("--allow-file-access");
  // The engine's stealth build presents a browser-like network and page fingerprint, which some sites need.
  if (env.MANA_ARCANA_STEALTH === "1") args.push("--stealth");
  const managed = /\.dll$/i.test(cli);
  const child = spawnFn(managed ? (env.MANA_DOTNET_PATH || "dotnet") : cli, managed ? args : args.slice(1), { stdio: "ignore", windowsHide: true });
  let exited = false;
  child.once("exit", () => (exited = true));
  child.once("error", () => (exited = true));
  const stop = () => killTree(child);
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!(await versionUp(port))) {
    if (exited || Date.now() > deadline) {
      await stop();
      throw new Error("Arcana didn't start");
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { endpoint: `http://127.0.0.1:${port}`, stop, child };
}

async function startArcanaPageApi(env, { storageDir, allowedOrigins } = {}) {
  const cli = resolveCli(env);
  if (!cli) throw new Error("The pinned Arcana install isn't available. Run tools/install-arcana.ps1.");
  const managed = /\.dll$/i.test(cli);
  const args = managed ? [cli] : [];
  args.push("api", "--port=0", `--arcana-parent-pid=${process.pid}`);
  if (storageDir) args.push(`--profile=${storageDir}`);
  if (env.MANA_ARCANA_ALLOW_PRIVATE_NETWORK === "1") args.push("--allow-private-network");
  const destinations = allowedOrigins ?? (env.MANA_ARCANA_ALLOWED_ORIGINS || "").split(/\s+/).filter(Boolean);
  for (const destination of destinations) args.push(`--folio-allow-origin=${destination}`);

  const child = spawn(managed ? (env.MANA_DOTNET_PATH || "dotnet") : cli, args, {
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout });
  const stop = () => killTree(child);
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  try {
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Arcana Page API readiness timed out")), READY_TIMEOUT_MS);
      const finish = (callback) => (value) => {
        clearTimeout(timer);
        callback(value);
      };
      lines.once("line", finish(resolve));
      child.once("error", finish(reject));
      child.once("close", finish((code) => reject(new Error(`Arcana Page API exited (${code}): ${stderr.trim()}`))));
    });
    const status = JSON.parse(ready);
    if (status.apiVersion !== API_VERSION || !["folio", "obscura"].includes(status.backend)) {
      throw new Error("Arcana returned an unsupported Page API readiness response");
    }
    const client = new ArcanaPageApiClient({ endpoint: status.endpoint, token: status.token });
    await client.health({ signal: AbortSignal.timeout(5000) });
    return { client, backend: status.backend, child, stop };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    lines.close();
  }
}

function openArcanaDefaultBrowser(env, url, execFileFn = execFile) {
  const target = new URL(url);
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
    throw new TypeError("Browser handoff requires an HTTP or HTTPS URL without embedded credentials");
  }
  const cli = resolveCli(env);
  if (!cli) throw new Error("The pinned Arcana install isn't available. Run tools/install-arcana.ps1.");
  const managed = /\.dll$/i.test(cli);
  const args = managed ? [cli, "fallback", target.href] : ["fallback", target.href];
  return new Promise((resolve, reject) => {
    execFileFn(managed ? (env.MANA_DOTNET_PATH || "dotnet") : cli, args, { windowsHide: true, timeout: 10000 },
      (error) => error ? reject(error) : resolve());
  });
}

// One JSON line per engine event, so a week of use can be counted (Arcana's M2
// exit: no unexplained fallback to Edge). Logging must never break browsing.
function recordEvent(file, type, details = {}) {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), type, ...details }) + "\n");
  } catch { /* best effort */ }
}

// A Playwright context on Arcana. close() also stops the engine; the
// context's own "close" fires when Arcana goes away. onEvent hears
// "arcana_disconnected" when Arcana dies without being asked to close.
async function launchArcana(chromium, env, options = {}) {
  const arcana = await startArcana(env, options);
  try {
    // isLocal: Arcana is on this machine, so a file input is given the file's path, which the engine reads.
    const browser = await chromium.connectOverCDP(arcana.endpoint, { isLocal: true });
    const ctx = browser.contexts()[0] || (await browser.newContext());
    await ctx.addInitScript(domShim.script);
    ctx.arcana = true;
    const close = ctx.close.bind(ctx);
    let closing = false;
    ctx.close = async () => {
      closing = true;
      await close().catch(() => {});
      await browser.close().catch(() => {});
      await arcana.stop();
    };
    browser.once("disconnected", () => {
      if (!closing) options.onEvent?.("arcana_disconnected");
      arcana.stop();
    });
    return ctx;
  } catch (e) {
    await arcana.stop();
    throw e;
  }
}

module.exports = { launchArcana, startArcana, startArcanaPageApi, openArcanaDefaultBrowser, resolveCli, recordEvent };
