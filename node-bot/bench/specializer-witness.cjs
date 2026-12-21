"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const delay = require("node:timers/promises").setTimeout;
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const read = file => fs.readFileSync(file, "utf8");
const json = file => JSON.parse(read(file));
const save = (file, data) => fs.writeFileSync(file, JSON.stringify(data), { flag: "wx", flush: true });
const bundlePin = "ce3b20cd9660e29f51505ddc5c28eedcef1074a54c7672c3ef654e8f42ab96b8";
const probePin = "b6a68f41d9fdc46cb05dd32da7b70dbbdb0d3f6827e5968fa13a2f2fd70dfd47";
async function main() {
  const [claim, name, kind] = process.argv.slice(2);
  const intent = read(0).trim();
  assert(/^[a-f0-9]{64}$/.test(intent) && /^out-[a-z0-9-]{1,40}$/.test(name));
  assert(["fixture", "bad", "probe"].includes(kind));
  const live = kind === "probe", mode = live ? "probe" : "probe-fixture";
  const runId = path.basename(claim), home = path.resolve(claim, "../../..");
  assert(/^[a-f0-9]{48}$/.test(runId) && claim === path.join(home, ".mana/probe-witness-v1", runId));
  const at = file => path.join(claim, file);
  const admission = read(at("admission.txt")).split("|");
  assert.equal(admission.length, 9);
  assert.deepEqual(admission.slice(-2), [String(process.ppid), String(process.pid)]);
  assert.deepEqual(admission.slice(0, 3), [runId, name, kind]);
  assert.equal(hash(admission.slice(0, 7).join("|")), intent);
  assert.equal(hash(fs.readFileSync(__filename)), admission[5]);
  assert.equal(hash(fs.readFileSync(process.execPath)), admission[6]);
  const until = Number(admission[3]);
  if (live) assert(until > Date.now() && until <= Date.now() + 240000);
  save(at("intent.json"), { intent, runId, name, kind });
  const bundle = path.join(home, ".mana/specializer-evidence/2026-12-21-091f1cca2769/final/bundle");
  const inventory = read(path.join(bundle, "review-files.json"));
  assert.equal(hash(inventory), bundlePin);
  for (const [file, pin] of Object.entries(JSON.parse(inventory))) {
    assert.equal(hash(fs.readFileSync(path.join(bundle, file))), pin);
  }
  const script = n => path.join(bundle, "node-bot/bench/specializer-" + n + ".js");
  require(script("bundle")).verify(bundle, bundlePin, true);
  const { verify } = require(script("probe"));
  const { model } = require(script("digit"));
  const { backendPin } = require(script("tiny"));
  const out = at(name), file = at("config.json"), grantFile = at("grant.json");
  const games = "D:\\Mana\\node-bot\\data\\game-wikis.json";
  const grant = { runId, scope: mode, release: true, stop: false, cpuCeiling: 75,
    expiresMs: live ? Math.min(until, Date.now() + 180000) : Date.now() + 180000, isolation: "AppContainer-stdio", probePin, bundlePin };
  const start = (entry, args, env = {}) => {
    const child = spawn(process.execPath, ["--no-global-search-paths", script(entry), ...args],
      { windowsHide: true, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] });
    child.done = once(child, "close");
    return child;
  };
  let guard, probe, pub, guardPin, configPin, pin, exit, closedAt;
  save(at("admitted.json"), grant);
  save(grantFile, grant);
  try {
    guard = start("guard", [at("guard"), games, grantFile]);
    const [chunk] = await once(guard.stdout, "data", { signal: AbortSignal.timeout(5000) });
    guardPin = /^GUARD_PIN ([a-f0-9]{64})\s*$/.exec(chunk.toString())[1];
    pub = json(at("guard/public.json"));
    assert.equal(hash(JSON.stringify(pub)), guardPin);
    assert(pub.runId === runId && pub.guardFile === at("guard/lease.json"));
    for (let i = 0; i < 50 && !fs.existsSync(pub.guardFile); i++) await delay(100);
    const config = { ...pub, mode, guardPin, backend:"D:\\GitHub Projects\\Aether\\build\\Release\\aether-cli.exe",
      backendSha256: backendPin, bundlePin, probePin, ...(kind === "bad" ? { bad: true } : {}),
      ...(live ? { weightsSha256: model.sha256, weights: path.join(home,
        ".cache/huggingface/hub/models--Qwen--Qwen2.5-0.5B-Instruct-GGUF/snapshots", model.revision, model.file) } : {}) };
    save(file, config);
    configPin = hash(read(file));
    require(script("watchdog")).externalGuard(config, true)(true);
    save(at("before.json"), { intent, out, guardPin, configPin, grantPin: hash(read(grantFile)), games: hash(read(games)) });
    console.log("GUARD_PIN", guardPin, "CONFIG_PIN", configPin);
    probe = start("probe", ["capture", out, file], { MANA_PROBE_CONFIG_SHA256: configPin,
      ...(live ? { MANA_PROBE_HANDOFF: runId } : {}) });
    for await (const line of require("node:readline").createInterface({ input: probe.stdout })) {
      if (!line.startsWith("PROBE_PIN ")) continue;
      pin = /^PROBE_PIN ([a-f0-9]{64})$/.exec(line)[1];
      assert.equal(read(out + ".pin"), pin);
      assert.equal(hash(read(path.join(out, "manifest.json"))), pin);
      save(at("output.json"), { pin, out, configPin, guardPin });
      console.log(line);
    }
    [exit] = await probe.done;
  } finally {
    save(grantFile + ".stop", { ...grant, release: false, stop: true });
    fs.renameSync(grantFile + ".stop", grantFile);
    closedAt = Date.now();
    if (guard) await guard.done;
  }
  const { payload, signature } = json(pub.guardFile);
  assert(crypto.verify(null, Buffer.from(payload), pub.guardKey, Buffer.from(signature, "base64")));
  const final = JSON.parse(payload);
  assert(final.runId === runId && final.stop === true && final.release === false);
  assert.equal(hash(read(file)), configPin);
  const status = verify(out, pin);
  assert(status.configPin === configPin && status.mode === mode && status.runId === runId && status.cleaned);
  assert.equal(exit, status.passed ? 0 : 1);
  const marker = read(path.join(out, "closed"));
  const { launch, result } = JSON.parse(JSON.parse(marker).payload);
  const scratch = path.dirname(launch.backend);
  assert(!fs.existsSync(scratch));
  const echo = result?.stdout ? JSON.parse(Buffer.from(result.stdout, "base64")).generated_text.trim() === "7" : null;
  const pins = Object.fromEntries(["admission.txt", "intent.json", "before.json", "admitted.json", "grant.json", "guard/public.json",
    "guard/lease.json", "guard/samples.jsonl", "config.json", "output.json", name + ".pin",
    name + "/manifest.json", name + "/closed"].map(f => [f, hash(fs.readFileSync(at(f)))]));
  save(at("receipt.json"), { intent, out, pins, closedAt, scratch, guard: guard.pid, probe: probe.pid,
    helper: launch.helperPid, broker: launch.pid, framingPassed: status.passed, exactDigitEcho: echo, status });
  console.log(JSON.stringify({ ...status, framingPassed: status.passed, exactDigitEcho: echo }));
  if (!status.passed) process.exitCode = 1;
}
main().catch(error => { console.error("WITNESS_REJECTED"); process.exitCode = 2; });
