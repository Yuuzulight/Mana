"use strict";

// Frozen separately from the public schedule and hidden checker under review.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { digest, withBackend, protectedPath } = require("./specializer-launch");
const { schedule, normalize } = require("./specializer-coding");
const { backendPin } = require("./specializer-tiny");
const schedulePin = "942fcc24d22afa4dcfb57ceb755217582f2dd37e83a65b6f066a0f9c8d0e7301";
const model = Object.freeze({
  repo: "Qwen/Qwen2.5-0.5B-Instruct-GGUF",
  revision: "9217f5db79a29953eb74d5343926648285ec7e67",
  file: "qwen2.5-0.5b-instruct-q4_k_m.gguf",
  blob: "a0ee18ee2bcb22c2b6c95360b292c2c40a2d7a03",
  sha256: "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db",
  bytes: 491400032,
});
const random = () => crypto.randomBytes(24).toString("hex");
const hash = value => digest(JSON.stringify(value));
function frozen() {
  const tasks = schedule();
  assert.equal(hash(tasks), schedulePin, "UNREVIEWED_ORDER");
  return tasks;
}
const limits = Object.freeze({ setupMs: 90000, diagnosticMs: 60000, armMs: 60000, attempts: 1, stdoutBytes: 32768,
  cleanupMs: 15000, judgeMs: 20000, closeMs: 15000, totalMs: 1140000 });
function diagnostic() {
  const args = [...frozen()[0].args];
  args[4] = "<|im_start|>user\n7<|im_end|>\n<|im_start|>assistant\n";
  return args;
}
function checkTokens(result, probe = false) {
  const reply = JSON.parse(Buffer.from(result.stdout, "base64"));
  const { prompt_tokens: input, generated_tokens: output } = reply;
  const prefix = [151644, 882, 198], suffix = [151645, 198, 151644, 77091, 198];
  if (probe) {
    assert.deepEqual(result.args, diagnostic());
    assert.deepEqual(input, [...prefix, 22, ...suffix], "TOKENIZER_MISMATCH");
  } else {
    assert.deepEqual(input.slice(0, 3), prefix);
    assert.deepEqual(input.slice(-5), suffix);
  }
  assert(output.length > 0 && output.length < 64 && output.at(-1) === 151645 &&
    !output.slice(0, -1).some(n => n >= 151643), "MISSING_EOS_OR_TRUNCATED");
  assert(reply.device === "Aether CPU Reference Backend" && reply.vram_allocated_bytes === 0 &&
    reply.moe_h2d_transfers === 0 && reply.mapped_model_bytes === model.bytes);
  assert(result.code === 0 && result.stderr === "" && Number.isFinite(result.ms) && result.ms > 0 && result.ms < limits.armMs);
  assert(Buffer.from(result.stdout, "base64").length <= limits.stdoutBytes);
  assert(typeof reply.generated_text === "string" && reply.generated_text.trim());
}
function preflight(config) {
  assert(/^[a-f0-9]{48}$/.test(config.runId) && process.env.MANA_SUPERVISED_HANDOFF === config.runId, "HANDOFF_REQUIRED");
  assert.equal(config.schedulePin, schedulePin);
  assert.equal(config.weightsSha256, model.sha256);
  assert.equal(config.backendSha256, backendPin);
  assert.equal(config.guardPin, hash({ guardKey: config.guardKey, guardFile: config.guardFile, runId: config.runId }));
  assert.equal(process.env.MANA_CODING_CONFIG_SHA256, hash(config), "OPERATOR_CONFIG_REQUIRED");
  require("./specializer-watchdog").externalGuard(config, true)(true);
  assert.equal(path.basename(config.weights), model.file);
  assert.equal(path.basename(path.dirname(config.weights)), model.revision);
  protectedPath(config.weights);
  assert.equal(fs.statSync(config.weights).size, model.bytes);
  frozen();
}
function held(mode) {
  const prefix = mode === "coding-fixture" ? "scripted-control-" : "";
  return frozen().filter(t => t.split === "held" && t.arm === "baseline")
    .map(t => ({ coding: true, group: prefix + t.family, body: prefix + t.args[4] }));
}
function inspect(mode, launch) {
  const live = mode === "coding";
  assert(live || mode === "coding-fixture");
  assert.equal(launch.mode, live ? "coding" : "fixture");
  assert(launch.transport === "AppContainer-stdio" && launch.port === null);
  assert(["ETIMEDOUT", "EACCES"].includes(launch.denied));
  const script = live ? "specializer-cpu.cjs" : "specializer-fixture.cjs";
  assert.equal(launch.scriptSha256, digest(fs.readFileSync(path.join(__dirname, script))));
  if (live) {
    assert.equal(launch.backendSha256, backendPin);
    assert.equal(launch.weightsSha256, model.sha256);
    assert.equal(launch.writeDenied, true);
  }
}
function reconstruct(mode, index, result, nonce) {
  assert(/^[a-f0-9]{48}$/.test(nonce));
  const live = mode === "coding";
  assert(Number.isSafeInteger(result.pid) && result.pid > 0 && Number.isFinite(result.ms));
  assert.equal(result.scripted, !live);
  if (live) checkTokens(result);
  const raw = normalize(index, result, live ? model.bytes : 1);
  return { mode: "coding", index, raw, nonce };
}
function summary(rows) {
  const tasks = frozen();
  assert.equal(rows.length, tasks.length);
  const groups = [];
  for (let i = 0; i < rows.length; i += 3) {
    const arms = Object.fromEntries(rows.slice(i, i + 3).map((row, j) => [tasks[i + j].arm, row]));
    const { baseline, candidate, rollback } = arms;
    const reply = row => JSON.parse(Buffer.from(row.result.stdout, "base64"));
    const a = reply(baseline), b = reply(rollback);
    const restored = hash([a.prompt_tokens, a.generated_tokens, a.generated_text, baseline.outcome.passed]) ===
      hash([b.prompt_tokens, b.generated_tokens, b.generated_text, rollback.outcome.passed]);
    groups.push({ family: tasks[i].family, split: tasks[i].split, baseline: baseline.outcome.passed,
      candidate: candidate.outcome.passed, rollback: rollback.outcome.passed, restored });
  }
  const complete = rows.every(r => !r.outcome.error);
  const regression = groups.some(g => g.baseline && !g.candidate);
  const rollbackMatched = groups.every(g => g.restored);
  const improved = complete && rollbackMatched && !regression && ["development", "held"].every(split =>
    groups.filter(g => g.split === split).reduce((gain, g) => gain + Number(g.candidate) - Number(g.baseline), 0) > 0);
  return { groups, complete, improved, regression, rollbackMatched,
    verdict: !complete ? "incomplete" : !rollbackMatched ? "rollback-mismatch" : regression ? "regression" :
      !improved ? "no-strict-gain" : "review-only", active: "baseline" };
}

async function capture(mode, out, config) {
  const live = mode === "coding";
  assert(process.connected && (live || mode === "coding-fixture"));
  const began = performance.now();
  if (live) preflight(config);
  const guard = live ? require("./specializer-watchdog").externalGuard(config, true) : null;
  const health = () => guard ? { observedMs: Date.now(), ...guard(false) } : null;
  const bundle = require("./specializer-bundle").verify();
  if (live) assert.equal(config.bundlePin, bundle);
  const run = live ? config.runId : random();
  const tasks = frozen();
  fs.mkdirSync(out);
  const ledger = require("./specializer-attestation");
  ledger.reserveHoldouts(held(mode), run);
  const file = path.join(out, "capture.jsonl");
  let cleanupStart;
  const finish = await withBackend(live ? mode : "fixture", out, live ? config : { codingFixture: true }, async ({ launch, exchange }) => {
    inspect(mode, launch);
    const pair = crypto.generateKeyPairSync("ed25519");
    const key = pair.publicKey.export({ type: "spki", format: "pem" });
    const setupMs = performance.now() - began;
    assert(setupMs < limits.setupMs);
    const manifest = { setupMs, limits, guardKey: live ? config.guardKey : null, diagnostic: live ? diagnostic() : null, domain: "mana-coding-v1", mode, run, bundle, key, launch, schedulePin,
      model: live ? model : "scripted", configPin: live ? hash(config) : null, reservations: hash(held(mode)) };
    const pin = hash(manifest);
    fs.writeFileSync(file, JSON.stringify(manifest) + "\n", { flag: "wx" });
    await require("./specializer-watchdog").anchor({ pin, run, mode, out });
    const sign = value => {
      const payload = JSON.stringify(value);
      return JSON.stringify({ payload, signature: crypto.sign(null, Buffer.from(payload), pair.privateKey).toString("base64") }) + "\n";
    };
    const request = async args => {
      const before = health();
      const start = performance.now();
      const response = await exchange("generate", JSON.stringify(args));
      const ms = performance.now() - start;
      return { ...JSON.parse(response), args, ms, scripted: !live, before, after: health() };
    };
    const compatibility = live ? await request(diagnostic()) : null;
    if (live) checkTokens(compatibility, true);
    const pending = [];
    for (const task of tasks) {
      const result = await request(task.args);
      const nonce = random();
      reconstruct(mode, task.index, result, nonce);
      const record = sign({ pin, run, task, nonce, result });
      fs.appendFileSync(path.join(out, "responses.jsonl"), record);
      pending.push(record);
    }
    cleanupStart = performance.now();
    return () => {
      const cleanupMs = performance.now() - cleanupStart;
      assert(cleanupMs < limits.cleanupMs && !fs.existsSync(path.dirname(launch.backend)));
      const cleanedAt = health();
      const signed = fs.readFileSync(path.join(out, "responses.jsonl"));
      assert.equal(signed.toString(), pending.join(""));
      const rows = [];
      let prior = pin;
      for (const record of pending) {
        const { payload, signature } = JSON.parse(record);
        assert(crypto.verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64")));
        const { task, nonce, result } = JSON.parse(payload);
        const input = reconstruct(mode, task.index, result, nonce);
        const start = performance.now();
        const outcome = require("./specializer-supervisor").judge(input);
        const judgeMs = performance.now() - start;
        assert(judgeMs < limits.judgeMs);
        const row = { pin, prior, run, task, nonce, result, outcome, judgeMs };
        fs.appendFileSync(file, sign(row));
        prior = hash(row);
        rows.push(row);
      }
      const closeStart = performance.now();
      ledger.verifyHoldouts(held(mode), run);
      assert.equal(require("./specializer-bundle").verify(), bundle);
      const decision = summary(rows);
      const finalSample = health();
      assert(performance.now() - closeStart < limits.closeMs && performance.now() - began < limits.totalMs);
      fs.writeFileSync(path.join(out, "closed"), sign({ pin, prior, run, count: rows.length, compatibility,
        cleanupMs, cleanedAt, finalSample, responses: digest(signed), log: digest(fs.readFileSync(file)), cleaned: true, decision }), { flag: "wx" });
      return decision;
    };
  });
  return finish();
}

function authenticate(mode, out, pin) {
  protectedPath(out);
  const bytes = fs.readFileSync(path.join(out, "capture.jsonl"));
  const lines = bytes.toString().split("\n");
  assert.equal(lines.pop(), "");
  const manifest = JSON.parse(lines.shift());
  const { run, key, launch } = manifest;
  assert.equal(hash(manifest), pin);
  assert(manifest.mode === mode && manifest.domain === "mana-coding-v1" && manifest.schedulePin === schedulePin);
  assert.equal(manifest.bundle, require("./specializer-bundle").verify());
  assert.deepEqual(manifest.model, mode === "coding" ? model : "scripted");
  assert.equal(manifest.reservations, hash(held(mode)));
  assert.equal(crypto.createPublicKey(key).asymmetricKeyType, "ed25519");
  inspect(mode, launch);
  require("./specializer-attestation").verifyHoldouts(held(mode), run);
  const tasks = frozen();
  assert.deepEqual(manifest.limits, limits);
  assert(manifest.setupMs > 0 && manifest.setupMs < limits.setupMs);
  assert.deepEqual(manifest.diagnostic, mode === "coding" ? diagnostic() : null);
  assert.equal(lines.length, tasks.length);
  const signed = fs.readFileSync(path.join(out, "responses.jsonl"));
  const records = signed.toString().split("\n");
  assert.equal(records.pop(), "");
  assert.equal(records.length, tasks.length);
  const verify = line => {
    const { payload, signature } = JSON.parse(line);
    assert.equal(line, JSON.stringify({ payload, signature }));
    assert(crypto.verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64")));
    return JSON.parse(payload);
  };
  let prior = pin;
  const seen = new Set();
  const rows = lines.map((line, index) => {
    const row = verify(line);
    const { nonce, result, outcome, judgeMs } = row;
    assert(judgeMs > 0 && judgeMs < limits.judgeMs);
    assert.deepEqual(verify(records[index]), { pin, run, task: tasks[index], nonce, result });
    assert.deepEqual(row, { pin, prior, run, task: tasks[index], nonce, result, outcome, judgeMs });
    assert(!seen.has(nonce));
    seen.add(nonce);
    require("./specializer-supervisor").checkOutcome(reconstruct(mode, index, result, nonce), outcome);
    prior = hash(row);
    return row;
  });
  const marker = fs.readFileSync(path.join(out, "closed"), "utf8");
  assert(marker.endsWith("\n"));
  const close = verify(marker.slice(0, -1));
  const { cleanupMs, cleanedAt, finalSample, compatibility } = close;
  assert(cleanupMs > 0 && cleanupMs < limits.cleanupMs);
  if (mode === "coding") {
    checkTokens(compatibility, true);
    let last = -1;
    for (const sample of [compatibility, ...rows.map(row => row.result)].flatMap(r => [r.before, r.after]).concat(cleanedAt, finalSample)) {
      const { payload, signature, observedMs } = sample;
      assert(crypto.verify(null, Buffer.from(payload), manifest.guardKey, Buffer.from(signature, "base64")));
      const lease = JSON.parse(payload);
      assert(lease.issuedMs >= last);
      require("./specializer-watchdog").validateCpuLease({ runId: run, bundlePin: manifest.bundle, schedulePin }, lease, observedMs, false);
      last = lease.issuedMs;
    }
  } else assert.equal(compatibility, null);
  assert.deepEqual(close, { pin, prior, run, count: rows.length, compatibility, cleanupMs, cleanedAt, finalSample, responses: digest(signed),
    log: digest(bytes), cleaned: true, decision: summary(rows) });
  return rows;
}
function replay(mode, out, pin) {
  const rows = authenticate(mode, out, pin);
  for (const [index, row] of rows.entries()) {
    const input = reconstruct(mode, index, row.result, random());
    const rerun = require("./specializer-supervisor").judge(input);
    assert.equal(rerun.passed, row.outcome.passed);
  }
  return summary(rows);
}
module.exports = { capture, replay, authenticate, frozen, held, reconstruct, preflight, model, schedulePin, limits, diagnostic, checkTokens, summary };
