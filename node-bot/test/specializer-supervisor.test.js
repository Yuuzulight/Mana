"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { spawn, execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { createInterface } = require("node:readline");
const { plan, selected } = require("../bench/specializer-trials");
const { digest, withBackend, verifyProbe } = require("../bench/specializer-launch");
const { replay, checkOutcome } = require("../bench/specializer-supervisor");
const { verifyExchange, verifyIdentity } = require("../bench/specializer-attestation");
const { wireBody } = require("../bench/specializer-policy");
const windows = process.platform === "win32";
const native = windows && fs.existsSync(require("../tools/analysis-sandbox").HELPER_PATH);
function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-signed-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }));
  return dir;
}
function completion(content) {
  return JSON.stringify({ model: "model.gguf", choices: [{ finish_reason: "stop", message: { content } }] });
}
test("disjoint reviewed families, matched rollback bytes and strict action grammar", () => {
  const controls = plan("fixture");
  const review = plan("review");
  assert.equal(review.length, 12);
  for (const task of review) {
    assert(!controls.some(c => c.family === task.family));
    const { messages, ...budget } = JSON.parse(task.body);
    assert.equal(messages.length, 1);
    assert(!task.body.includes("trial.json") && !task.body.includes("oracle.cjs"));
    assert.deepEqual(budget, { model: "model.gguf", seed: 42, temperature: 0, max_tokens: 64, stream: false,
      enable_thinking: false, chat_template_kwargs: { enable_thinking: false } });
    if (task.arm === "rollback") assert.equal(task.body, review.find(t => t.family === task.family && t.arm === "baseline").body);
  }
  for (const text of ["P E0", "F E0", "F P E8", "F P E0; exit", "F R R P E0"]) assert(selected(completion(text), review[0]).error);
  const input = { mode: "fixture", index: 0, nonce: "a".repeat(48), raw: completion("F P E0") };
  assert.throws(() => checkOutcome(input, { passed: true, exitCode: 0, actions: [], sandbox: "AppContainer", output: "" }));
  assert.throws(() => verifyProbe(['{"model_loaded":false}', "{}", "{}"], { mode: "fixture" }));
});

test("real backend refused without explicit handoff before file access", { skip: !windows }, async t => {
  await assert.rejects(withBackend("review", scratch(t), {}, () => {}), /EXTERNAL_GUARD_REQUIRED/);
});

test("CPU backend is pinned, locked, observed and stopped before signature replay", { skip: !native }, t => {
  const dir = scratch(t);
  const out = path.join(dir, "capture");
  const log = execFileSync(process.execPath, [require.resolve("../bench/specializer-supervisor"), "capture", "fixture", out],
    { encoding: "utf8", timeout: 120000, windowsHide: true });
  const pin = /^SUPERVISOR_PIN ([0-9a-f]{64})$/m.exec(log)[1];
  const file = path.join(out, "capture.jsonl");
  const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
  const manifest = JSON.parse(lines[0]);
  assert.equal(manifest.launch.weightsSha256, digest(fs.readFileSync(path.join(out, "model.gguf"))));
  assert.equal(manifest.launch.scriptSha256, digest(fs.readFileSync(require.resolve("../bench/specializer-fixture.cjs"))));
  assert(!lines.join("").includes("PRIVATE KEY"));
  assert.equal(JSON.parse(fs.readFileSync(out + ".pin")).pin, pin);
  const marker = path.join(out, "closed");
  const original = fs.readFileSync(marker);
  fs.unlinkSync(marker);
  assert.throws(() => replay(file, pin, "fixture"));
  fs.writeFileSync(marker, original.toString().replace("true", "false"));
  assert.throws(() => replay(file, pin, "fixture"));
  fs.writeFileSync(marker, original);
  assert.deepEqual(replay(file, pin, "fixture").map(r => r.passed), [false, true, false, false, true, true]);
  assert.throws(() => replay(file, pin, "review"));
  assert.throws(() => replay(file, "f".repeat(64), "fixture"));
  for (const mutate of [
    a => a.pop(), a => a[2] = a[1], a => a[0] = a[0].replace("fixture", "review"),
    a => a[1] = a[1].replace("E1", "E0"), a => a[1] = a[1].replace("false", "true"),
  ]) {
    const changed = [...lines];
    mutate(changed);
    assert.notDeepEqual(changed, lines);
    fs.writeFileSync(file, changed.join("\n"));
    assert.throws(() => replay(file, pin, "fixture"));
  }
});

test("independent v2 bridge signs exact upstream bytes, denies repeated nonces and redirects", { skip: !windows }, async t => {
  const home = scratch(t);
  t.mock.method(os, "homedir", () => home);
  const out = path.join(home, "bridge");
  const child = spawn(process.execPath, [require.resolve("../bench/specializer-bridge"), "fixture", out],
    { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  let pin;
  const exit = once(child, "exit");
  try {
    const [line] = await once(createInterface({ input: child.stdout }), "line", { signal: AbortSignal.timeout(20000) });
    const record = fs.readFileSync(path.join(out, "bridge.json"), "utf8");
    assert.equal(line, "BRIDGE_PIN " + digest(record));
    pin = digest(record);
    const { port, identity } = JSON.parse(record);
    const root = path.join(home, ".mana", "specializer");
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, "supervisor.json"), JSON.stringify(identity));
    assert.throws(() => fs.appendFileSync(path.join(out, "model.gguf"), "changed"), /EBUSY|EACCES|EPERM/);
    const url = "http://127.0.0.1:" + port;
    const trial = "1".repeat(48) + ".capacity.baseline";
    const headers = nonce => ({ "X-Mana-Nonce": nonce, "X-Mana-Trial": trial });
    const challenge = "2".repeat(48);
    const health = await fetch(url + "/health", { headers: headers(challenge) });
    assert.equal(health.status, 200);
    verifyIdentity(identity, trial, challenge, await health.text(), health.headers.get("X-Mana-Signature"));
    assert.equal((await fetch(url + "/health", { headers: headers(challenge) })).status, 400);
    const nonce = "3".repeat(48);
    const body = wireBody({ name: "model.gguf" }, "Return an integer literal");
    const post = await fetch(url + "/v1/chat/completions", { method: "POST", headers: headers(nonce), body });
    assert.equal(post.status, 200);
    const receipt = { body, raw: await post.text(), trial, nonce, signature: post.headers.get("X-Mana-Signature") };
    assert.equal(verifyExchange(receipt, identity, body, trial), 14);
    assert.throws(() => verifyExchange({ ...receipt, raw: receipt.raw.replace("14", "15") }, identity, body, trial));
    assert.equal((await fetch(url + "/other")).status, 400);
    const { start, main, rollback } = require("../bench/specialize");
    const { classify } = require("../bench/specializer-policy");
    const dir = path.join(home, "denied");
    await start(dir, [classify({ id: "101-demo", passed: false, rounds: 35, maxRounds: 35 })], "fixture", async () => false);
    const args = ["solve", dir, "Compute 7 + 7.", String(port), "cpu-fixture"];
    const expected = { fixture: true, id: "baseline", value: 14 };
    assert.deepEqual(await main(args), expected);
    require("../bench/specializer-attestation").rememberCurrent();
    const rotated = require("node:crypto").generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
    fs.writeFileSync(path.join(root, "supervisor.json"), JSON.stringify({ ...identity, publicKey: rotated }));
    assert.equal(verifyExchange(receipt, identity, body, trial, true), 14);
    assert.throws(() => verifyExchange(receipt, identity, body, trial));
    rollback(dir);
    fs.writeFileSync(path.join(root, "supervisor.json"), JSON.stringify(identity));
    assert.deepEqual(await main(args), expected);
  } finally {
    child.stdin.end();
    const [code] = await exit;
    assert.equal(code, 0);
  }
  const { verifyClosed } = require("../bench/specializer-bridge");
  assert.equal(verifyClosed(out, pin), 8);
  const log = path.join(out, "receipts.jsonl");
  const rows = fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse).slice(2);
  assert(rows.every(r => r.trial.endsWith(".solve.baseline")));
  assert.deepEqual(rows.map(r => !!r.body), [false, true, false, false, true, false]);
  fs.appendFileSync(log, "garbage");
  assert.throws(() => verifyClosed(out, pin));
});

test("lease rejects stale, online and unsafe resources", () => {
  const { validateLease } = require("../bench/specializer-watchdog");
  const config = { runId: "a".repeat(48) };
  const lease = { ...config, issuedMs: 500, offline: true, exclusive: true, gameplay: false, stop: false, ramPercent: 67.67, freeGpuMiB: 5350 };
  const loop = { lo: [{ internal: true, address: "::1" }] };
  validateLease(config, lease, 600, loop, true);
  for (const change of [{ issuedMs: 0 }, { stop: true }, { offline: false }, { gameplay: true }, { freeGpuMiB: 5349 }, { ramPercent: 68 }]) {
    assert.throws(() => validateLease(config, { ...lease, ...change }, 1000, loop, true));
  }
  assert.throws(() => validateLease(config, lease, 600, { ...loop, eth: [{ internal: false }] }, false));
  assert.throws(() => validateLease(config, { ...lease, ramPercent: 78 }, 600, loop, false));
});
