"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { digest, withBackend, protectedPath } = require("./specializer-launch");
const { tiny, backendPin, requests } = require("./specializer-tiny");
const weightsPin = "316087900679a12f02fa6cdad14b13f0747c851aeba6a1f80a8f190b5309df15";
const random = () => crypto.randomBytes(24).toString("hex");
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });

function checkRows(rows) {
  assert.equal(rows.length, requests.length);
  for (const [i, row] of rows.entries()) {
    const { pid, code, stdout, stderr, ms } = row;
    assert.deepEqual(row, { request: requests[i], pid, code: 0, stdout, stderr: "", ms });
    assert(Number.isSafeInteger(pid) && pid > 0 && ms > 0 && ms < 10000);
    const bytes = Buffer.from(stdout, "base64");
    assert.equal(bytes.toString("base64"), stdout);
    const reply = JSON.parse(bytes);
    assert.deepEqual(reply.prompt_tokens, requests[i][4].split(",").map(Number));
    assert.equal(reply.device, "Aether CPU Reference Backend");
    assert.equal(reply.vram_allocated_bytes, 0);
    assert.equal(reply.mapped_model_bytes, tiny().length);
    assert.equal(reply.moe_h2d_transfers, 0);
    assert.equal(reply.generated_tokens.length, 2);
    for (const value of [reply.prefill_ms, reply.decode_ms, reply.ttft_ms]) assert(Number.isFinite(value) && value >= 0);
  }
}

async function judge(rows, nonce) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mana-cpu-check-"));
  try {
    const cwd = path.join(root, "bench-check");
    fs.mkdirSync(cwd);
    const bytes = JSON.stringify({ rows, nonce });
    fs.writeFileSync(path.join(cwd, "observed.json"), bytes);
    fs.writeFileSync(path.join(cwd, "oracle.cjs"), fs.readFileSync(path.join(__dirname, "specializer-cpu-oracle.cjs")));
    const gate = require("./self-work-bench").benchTestGate(root);
    const type = "self-work-sandbox-tests";
    gate.registerExecutor(type, () => require("../tools/native-execution").runSandboxedTestCommand("node oracle.cjs", cwd));
    const { status, result } = await gate.requestApproval(type, { payload: { cwd, unrestricted: false } });
    assert(status === "approved" && result.timedOut === false && [0, 1].includes(result.exitCode));
    const passed = result.exitCode === 0;
    assert.equal(result.output.trim(), JSON.stringify({ nonce, digest: digest(bytes), passed }));
    return { sandbox: "AppContainer", passed, exit: result.exitCode, output: result.output };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function verifyLaunch(launch) {
  assert(launch.mode === "cpu" && launch.transport === "AppContainer-stdio" && launch.writeDenied === true);
  assert(["EACCES", "ETIMEDOUT"].includes(launch.denied) && launch.port === null);
  assert.equal(launch.backendSha256, backendPin);
  assert.equal(launch.weightsSha256, weightsPin);
  assert.equal(launch.scriptSha256, digest(fs.readFileSync(path.join(__dirname, "specializer-cpu.cjs"))));
  assert.equal(digest(tiny()), weightsPin);
}

async function capture(out, config) {
  assert(process.connected && require("./specializer-bundle").packaged());
  const bundle = require("./specializer-bundle").verify();
  assert.equal(config.bundlePin, bundle);
  const run = config.runId || random();
  fs.mkdirSync(out);
  const seal = await withBackend("cpu", out, config, async ({ launch, exchange }) => {
    verifyLaunch(launch);
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    const key = publicKey.export({ type: "spki", format: "pem" });
    const manifest = { domain: "mana-tiny-cpu-v1", run, key, bundle, launch, requests };
    const pin = digest(JSON.stringify(manifest));
    write(path.join(out, "manifest.json"), manifest);
    await require("./specializer-watchdog").anchor({ pin, run, mode: "cpu", out });
    const rows = [];
    for (const request of requests) {
      const t = performance.now();
      const result = JSON.parse(await exchange("generate", JSON.stringify(request)));
      rows.push({ request, ...result, ms: performance.now() - t });
    }
    checkRows(rows);
    return async () => {
      assert(!fs.existsSync(path.dirname(launch.backend)));
      const nonce = random();
      const outcome = await judge(rows, nonce);
      assert.equal(require("./specializer-bundle").verify(), bundle);
      const payload = JSON.stringify({ domain: manifest.domain, run, pin, rows, nonce, outcome, cleaned: true });
      write(path.join(out, "closed"), { payload, signature: crypto.sign(null, Buffer.from(payload), privateKey).toString("base64") });
      assert(outcome.passed);
    };
  });
  await seal();
}

async function replay(out, pin) {
  protectedPath(out);
  const manifest = JSON.parse(fs.readFileSync(path.join(out, "manifest.json")));
  assert.equal(digest(JSON.stringify(manifest)), pin);
  const { domain, run, key, launch, bundle } = manifest;
  assert.equal(domain, "mana-tiny-cpu-v1");
  assert.equal(crypto.createPublicKey(key).asymmetricKeyType, "ed25519");
  assert.deepEqual(manifest.requests, requests);
  require("./specializer-bundle").verify(undefined, bundle);
  verifyLaunch(launch);
  assert.equal(digest(fs.readFileSync(path.join(out, "model.gguf"))), weightsPin);
  const raw = fs.readFileSync(path.join(out, "closed"), "utf8");
  const { payload, signature } = JSON.parse(raw);
  assert.equal(raw, JSON.stringify({ payload, signature }) + "\n");
  assert(crypto.verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64")));
  const { rows, nonce, outcome } = JSON.parse(payload);
  assert.equal(payload, JSON.stringify({ domain, run, pin, rows, nonce, outcome, cleaned: true }));
  checkRows(rows);
  assert.deepEqual(await judge(rows, nonce), outcome);
  assert(outcome.passed);
  return { mode: "cpu", syntheticWeights: true, sandbox: outcome.sandbox, generated: rows.map(row =>
    JSON.parse(Buffer.from(row.stdout, "base64")).generated_tokens), passed: true };
}
module.exports = { capture, replay, checkRows, verifyLaunch };
