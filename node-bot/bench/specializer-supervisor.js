"use strict";

// Trusted parent only. Neither the backend nor the judge receives signing
// material or a general signing endpoint. The child sees only one trial.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { plan, selected } = require("./specializer-trials");
const { digest, verifyProbe, withBackend } = require("./specializer-launch");
const bundle = require("./specializer-bundle");

const random = () => crypto.randomBytes(24).toString("hex");
function trustedFiles() {
  const files = ["specializer-judge.js", "specializer-trials.js", "specializer-hidden.cjs",
    "specializer-launch.js", "specializer-supervisor.js", "specializer-lock.ps1", "specializer-attestation.js",
    "specializer-bundle.js", "specializer-watchdog.js", "specializer-bridge.js", "specializer-fixture.cjs",
    "../self-work.js", "self-work-bench.js", "../tools/native-execution.js",
    "../../tools/analysis-sandbox/bundle/Mana.AnalysisSandbox.exe"];
  return Object.fromEntries(files.map(name => [name, digest(fs.readFileSync(path.join(__dirname, name)))]));
}
function reviewedFiles() {
  return { critical: trustedFiles(), bundle: bundle.packaged() ? bundle.verify() : null };
}
function checkOutcome(input, row) {
  const task = plan(input.mode)[input.index];
  const choice = selected(input.raw, task);
  if (choice.error) return assert.deepEqual(row, { error: choice.error, passed: false });
  const tools = { F: "self_work__files", R: "self_work__read", P: "self_work__plan", E: "coding__propose_edit" };
  assert.equal(typeof row.passed, "boolean");
  const output = JSON.stringify({ nonce: input.nonce, digest: digest(choice.edit), passed: row.passed });
  assert.deepEqual(row, { actions: choice.commands.map(c => tools[c[0]]), sandbox: "AppContainer",
    exitCode: row.passed ? 0 : 1, output: output + "\n", passed: row.passed });
}
function judge(input) {
  const env = Object.fromEntries(["SystemRoot", "WINDIR", "PATH", "TEMP", "TMP", "ComSpec", "USERPROFILE"]
    .map(k => [k, process.env[k]]));
  const data = execFileSync(process.execPath, ["--no-global-search-paths", path.join(__dirname, "specializer-judge.js")],
    { input: JSON.stringify(input), encoding: "utf8", env, windowsHide: true, timeout: input.mode === "coding" ? 20000 : 90000, maxBuffer: 65536 });
  const result = JSON.parse(data);
  checkOutcome(input, result);
  return result;
}

async function capture(mode, out, config = {}) {
  assert(["fixture", "review"].includes(mode));
  fs.mkdirSync(out, { mode: 0o700 });
  const run = mode === "fixture" ? random() : config.runId;
  const suite = plan(mode);
  const file = path.join(out, "capture.jsonl");
  const files = reviewedFiles();
  if (mode === "review") {
    assert(files.bundle && process.connected, "SEALED_WATCHDOG_REQUIRED");
    assert.equal(config.reviewSha256, digest(JSON.stringify({ files, suite })), "REVIEW_REQUIRED");
  }
  const close = await withBackend(mode, out, config, async ({ launch, exchange, probe, check }) => {
    const pair = crypto.generateKeyPairSync("ed25519");
    const key = pair.publicKey.export({ type: "spki", format: "pem" });
    const manifest = { version: 2, run, key, launch, files, schedule: digest(JSON.stringify(suite)) };
    const pin = digest(JSON.stringify(manifest));
    fs.writeFileSync(file, JSON.stringify(manifest) + "\n", { flag: "wx", mode: 0o600 });
    await require("./specializer-watchdog").anchor({ pin, run, mode, out });
    if (mode === "review") {
      const held = suite.filter(t => t.split === "held" && t.arm === "baseline");
      require("./specializer-attestation").reserveHoldouts(held.map(t => ({ group: t.family, body: t.body })), run);
    }
    let prior = pin;
    for (const [index, task] of suite.entries()) {
      const nonce = random();
      const before = await probe();
      const start = performance.now();
      const raw = await exchange("/v1/chat/completions", task.body);
      const ms = performance.now() - start;
      const after = await probe();
      const outcome = judge({ mode, index, raw, nonce });
      check();
      assert.deepEqual(trustedFiles(), files.critical);
      const payload = JSON.stringify({ pin, run, prior, index, nonce, before, body: task.body, raw, ms, after, outcome });
      const signature = crypto.sign(null, Buffer.from(payload), pair.privateKey).toString("base64");
      fs.appendFileSync(file, JSON.stringify({ payload, signature }) + "\n");
      prior = digest(payload);
      console.log("OBSERVED", index, task.family, task.arm, outcome.error || outcome.exitCode);
    }
    return () => {
      assert.deepEqual(reviewedFiles(), files);
      const payload = JSON.stringify({ domain: "mana-close-v2", pin, run, prior, count: suite.length,
        log: digest(fs.readFileSync(file)), pid: launch.pid, port: launch.port, reaped: true, listenerClosed: true });
      return JSON.stringify({ payload, signature: crypto.sign(null, Buffer.from(payload), pair.privateKey).toString("base64") }) + "\n";
    };
  });
  fs.writeFileSync(path.join(out, "closed"), close(), { flag: "wx", mode: 0o600 });
}

function replay(file, pin, mode) {
  assert(["fixture", "review"].includes(mode));
  const log = fs.readFileSync(file);
  const [manifest, ...rows] = log.toString("utf8").trimEnd().split(/\r?\n/).map(l => JSON.parse(l));
  assert.equal(digest(JSON.stringify(manifest)), pin);
  const { launch, key, run } = manifest;
  assert(manifest.version === 2 && launch.mode === mode && /^[a-f0-9]{48}$/.test(run));
  assert.equal(crypto.createPublicKey(key).asymmetricKeyType, "ed25519");
  assert.deepEqual(manifest.files, reviewedFiles());
  const suite = plan(mode);
  assert.equal(manifest.schedule, digest(JSON.stringify(suite)));
  assert.equal(rows.length, suite.length);
  let prior = pin;
  const seen = new Set();
  const checks = [];
  for (const [index, row] of rows.entries()) {
    const { payload, signature } = row;
    assert.deepEqual(row, { payload, signature });
    assert(crypto.verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64")));
    const item = JSON.parse(payload);
    const { nonce, raw, ms, outcome, before, after } = item;
    assert.deepEqual(item, { pin, run, prior, index, nonce, before, body: suite[index].body, raw, ms, after, outcome });
    assert(typeof ms === "number" && ms > 0 && ms < 550000);
    assert(/^[0-9a-f]{48}$/.test(nonce) && !seen.has(nonce));
    seen.add(nonce);
    verifyProbe(before, launch);
    verifyProbe(after, launch);
    const input = { mode, index, raw, nonce };
    checkOutcome(input, outcome);
    checks.push({ input, outcome });
    prior = digest(payload);
  }
  const marker = fs.readFileSync(path.join(path.dirname(file), "closed"), "utf8");
  const { payload, signature } = JSON.parse(marker);
  assert.equal(marker, JSON.stringify({ payload, signature }) + "\n");
  assert(crypto.verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64")), "BAD_CLOSE");
  assert.equal(payload, JSON.stringify({ domain: "mana-close-v2", pin, run, prior, count: rows.length,
    log: digest(log), pid: launch.pid, port: launch.port, reaped: true, listenerClosed: true }));
  // Authenticate the entire chain before invoking even one sandbox.
  return checks.map(({ input, outcome }, index) => {
    const fresh = { ...input, nonce: random() };
    const rerun = judge(fresh);
    assert.equal(rerun.passed, outcome.passed);
    const { arm, family, split } = suite[index];
    return { family, arm, split, passed: rerun.passed, error: rerun.error || null };
  });
}
if (require.main === module) {
  const [command, mode, file, extra] = process.argv.slice(2);
  Promise.resolve().then(async () => {
    if (command === "review-digest") {
      assert(bundle.packaged(), "EXPORT_BUNDLE_FIRST");
      return console.log(digest(JSON.stringify({ files: reviewedFiles(), suite: plan("review") })));
    }
    if (command === "capture" && !process.connected) return require("./specializer-watchdog").watch(mode, file, extra);
    if (["coding", "coding-fixture"].includes(mode)) {
      const coding = require("./specializer-capture");
      if (command === "capture") return console.log(JSON.stringify(await coding.capture(mode, file, extra ? JSON.parse(fs.readFileSync(extra)) : {})));
      if (command === "replay") return console.log(JSON.stringify(coding.replay(mode, file, extra)));
    }
    if (mode === "cpu" && command === "capture") return require("./specializer-runtime").capture(file, JSON.parse(fs.readFileSync(extra)));
    if (mode === "cpu" && command === "replay") return console.log(JSON.stringify(await require("./specializer-runtime").replay(file, extra)));
    if (command === "capture") return capture(mode, file, extra ? JSON.parse(fs.readFileSync(extra, "utf8")) : {});
    if (command === "replay") return console.log(JSON.stringify(replay(file, extra, mode)));
    throw new Error("BAD_COMMAND");
  }).catch(() => { console.error("SUPERVISOR_FAILED"); process.exitCode = 1; });
}
module.exports = { replay, checkOutcome, reviewedFiles, judge };
