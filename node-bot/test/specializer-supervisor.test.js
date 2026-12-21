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
  assert.equal(manifest.launch.transport, "AppContainer-stdio");
  const samples = fs.readFileSync(out + ".resources.jsonl", "utf8").trim().split("\n").map(JSON.parse);
  assert(samples.length > 1 && samples.every(s => s.ramPercent < 78 && s.totalMs >= s.idleMs));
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

test("resource sampler rejects invalid counters and enforces both thresholds", () => {
  const { sample } = require("../bench/specializer-watchdog");
  const system = free => ({ totalmem: () => 10000, freemem: () => free });
  assert.equal(sample(true, system(3233)).ramPercent, 67.67);
  assert.throws(() => sample(true, system(3232)));
  assert.throws(() => sample(false, system(2200)));
  assert.throws(() => sample(false, system(NaN)));
  assert.throws(() => require("../bench/specializer-launch").protectedPath("relative"));
});

test("native helper drains offline backend and its descendant on owner death", { skip: !native }, async t => {
  const dir = scratch(t);
  const owner = spawn(process.execPath, ["-e",
    "require(process.argv[1]).withBackend('fixture', process.argv[2], {tree:true}, async ({launch}) => {" +
    "console.log(JSON.stringify(launch));await new Promise(()=>{});})", require.resolve("../bench/specializer-launch"), dir],
    { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  const exit = once(owner, "exit");
  t.after(() => { if (owner.exitCode === null && owner.signalCode === null) owner.kill(); });
  const [line] = await once(createInterface({ input: owner.stdout }), "line", { signal: AbortSignal.timeout(15000) });
  const launch = JSON.parse(line);
  const alive = pid => {
    try { process.kill(pid, 0); return true; } catch (error) { assert.equal(error.code, "ESRCH"); return false; }
  };
  const pids = [launch.pid, launch.descendant, launch.helperPid];
  assert(pids.every(pid => Number.isInteger(pid) && pid > 0 && alive(pid)));
  assert(["EACCES", "ETIMEDOUT"].includes(launch.denied));
  owner.kill();
  await exit;
  for (let i = 0; i < 100 && pids.some(alive); i++) await require("node:timers/promises").setTimeout(100);
  assert(!pids.some(alive));
  assert(!fs.existsSync(path.dirname(launch.backend)));
  console.log("TREE_DRAINED", JSON.stringify({ pids, denied: launch.denied }));
});

test("dedicated closed CPU bridge, genuine rotation, offline rollback and restored trust", { skip: !native, timeout: 90000 }, async t => {
  const home = scratch(t);
  t.mock.method(os, "homedir", () => home);
  const root = path.join(home, ".mana", "specializer");
  fs.mkdirSync(root, { recursive: true });
  const trust = identity => fs.writeFileSync(path.join(root, "supervisor.json"), JSON.stringify(identity));
  const { start, active, rollback, read } = require("../bench/specialize");
  const { classify, verify } = require("../bench/specializer-policy");
  const { verifyClosed, verifyTrial } = require("../bench/specializer-bridge");
  async function launch(name) {
    const out = path.join(process.env.MANA_CPU_PROOF || home, name);
    const child = spawn(process.execPath, [require.resolve("../bench/specializer-bridge"), "fixture", out],
      { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
    const exit = once(child, "exit");
    t.after(async () => { child.stdin.end(); await exit; });
    const [line] = await once(createInterface({ input: child.stdout }), "line", { signal: AbortSignal.timeout(15000) });
    const pin = JSON.parse(fs.readFileSync(out + ".pin")).pin;
    assert.equal(line, "BRIDGE_PIN " + pin);
    const { identity, port } = JSON.parse(fs.readFileSync(path.join(out, "bridge.json")));
    trust(identity);
    return { identity, out, pin, port, finish: async () => {
      assert.throws(() => verifyClosed(out, pin));
      child.stdin.end();
      const [code] = await exit;
      assert.equal(code, 0);
    } };
  }
  const old = await launch("original");
  const model = { name: "cpu-fixture", port: old.port };
  const dir = path.join(home, "experiment");
  const signal = classify({ id: "101-demo", passed: false, rounds: 35, maxRounds: 35 });
  const result = await start(dir, [signal], model, async () => {
    assert.equal(verifyClosed(old.out, old.pin), 30);
    return true;
  }, "numeric", old);
  assert.equal(result.active, "check-v1");
  const run = read(dir);
  const bad = structuredClone(run);
  delete bad.closure;
  delete bad.receipt;
  bad.receipt = require("../bench/specializer-receipt").mac("execution", bad);
  assert.throws(() => verify(bad));
  assert.equal(verify(run).eligible, "check-v1");
  for (const change of [{ text: "" }, { pin: "0".repeat(64) }, { log: run.closure.log.trimEnd() }]) {
    assert.throws(() => verifyTrial({ ...run, closure: { ...run.closure, ...change } }));
  }
  assert.throws(() => verifyTrial({ ...run, held: [] }));
  const altered = JSON.parse(run.closure.text);
  altered.signature = Buffer.alloc(64).toString("base64");
  assert.throws(() => verifyTrial({ ...run, closure: { ...run.closure, text: JSON.stringify(altered) + "\n" } }));
  assert.throws(() => verifyTrial({ ...run, trial: "f".repeat(48) }));
  const rotated = await launch("rotated");
  assert.notEqual(old.identity.publicKey, rotated.identity.publicKey);
  assert.equal(active(dir, model), "baseline");
  const { main } = require("../bench/specialize");
  await main(["solve", dir, "Compute 7 + 7.", String(rotated.port), "cpu-fixture"]);
  await rotated.finish();
  assert.equal(verifyClosed(rotated.out, rotated.pin), 3);
  assert.equal(read(dir).decision.eligible, "check-v1");
  const backup = fs.readFileSync(path.join(dir, "specialist-lessons.json"));
  fs.unlinkSync(path.join(root, "supervisor.json"));
  assert.equal(rollback(dir), "baseline");
  trust(old.identity);
  fs.writeFileSync(path.join(dir, "specialist-lessons.json"), backup);
  assert.equal(active(dir, model), "baseline");
  assert.equal(read(dir).decision.eligible, "check-v1");
});

test("external GPU and gameplay guard rejects hostile, stale and unsafe samples", { skip: !windows }, t => {
  const crypto = require("node:crypto");
  const { externalGuard } = require("../bench/specializer-watchdog");
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const guardFile = path.join(scratch(t), "heartbeat.json");
  const runId = "4".repeat(48);
  const guard = externalGuard({ runId, guardFile, guardKey: publicKey.export({ type: "spki", format: "pem" }) });
  const lease = { domain: "mana-resource-v1", runId, device: "RTX 5080", issuedMs: 1000, cpuPercent: 12, gpuPercent: 0,
    uuid: "GPU-11223344-1234-1234-1234-123456789abc",
    competingJobs: 0, gameplay: false, stop: false, offline: true, exclusive: true, freeGpuMiB: 5350, ramPercent: 67.67 };
  function publish(changes, key = privateKey) {
    const payload = JSON.stringify({ ...lease, ...changes });
    const signature = crypto.sign(null, Buffer.from(payload), key).toString("base64");
    fs.writeFileSync(guardFile, JSON.stringify({ payload, signature }));
  }
  assert.throws(() => guard(true, 1000));
  publish({}, crypto.generateKeyPairSync("ed25519").privateKey);
  assert.throws(() => guard(true, 1000), /UNTRUSTED_GUARD/);
  publish({ freeGpuMiB: 5349 });
  assert.throws(() => guard(true, 1000));
  publish({});
  assert.deepEqual(guard(true, 1000), lease);
  assert.throws(() => guard(false, 2000));
  for (const change of [{ cpuPercent: undefined }, { gpuPercent: -1 }, { uuid: "" }, { gameplay: true }, { gameplay: undefined }, { stop: true }, { freeGpuMiB: 1279 },
    { ramPercent: 78 }, { competingJobs: 1 }, { exclusive: false }, { offline: false }, { device: "other" }, { runId: "x" }]) {
    publish({ issuedMs: 1100, ...change });
    assert.throws(() => guard(false, 1100));
  }
  publish({ issuedMs: 1100, freeGpuMiB: 1280 });
  assert.equal(guard(false, 1100).freeGpuMiB, 1280);
  publish({});
  assert.throws(() => guard(false, 1200));
});

test("tiny CPU request is fixed and rejects simulated backend or device substitution", () => {
  const { tiny, requests } = require("../bench/specializer-tiny");
  const { checkRows } = require("../bench/specializer-runtime");
  assert.equal(digest(tiny()), "316087900679a12f02fa6cdad14b13f0747c851aeba6a1f80a8f190b5309df15");
  const rows = requests.map(request => ({ request, pid: 1, code: 0, ms: 1, stderr: "",
    stdout: Buffer.from(JSON.stringify({ device: "GPU", prompt_tokens: request[4].split(",").map(Number) })).toString("base64") }));
  assert.throws(() => checkRows(rows), /GPU/);
  rows[0].request = ["serve"];
  assert.throws(() => checkRows(rows));
  assert.throws(() => checkRows([]));
});

test("producer fails closed on malformed process inventory, GPU readings, timing and absent release", () => {
  const { parseGpu, gaming, cpuDelta, decide } = require("../bench/specializer-guard");
  const uuid = "GPU-11223344-1234-1234-1234-123456789abc";
  const gpu = uuid + ", NVIDIA GeForce RTX 5080, 5500, 12";
  const header = "gpu_uuid, pid";
  const clean = parseGpu(gpu, header);
  assert.equal(parseGpu(gpu, header + "\n" + uuid + ", 42").competingJobs, 1);
  assert.throws(() => parseGpu(gpu, ""));
  assert.throws(() => parseGpu(gpu.replace("5500", "N/A"), header));
  assert.throws(() => parseGpu(gpu + "\n" + gpu, header));
  const listing = ["System", "node.exe", "FFXIV_DX11.exe"].map((n, i) => '"' + n + '","' + i + '","C","1","1 K"').join("\n");
  assert(gaming(listing, ["ffxiv_dx11.exe"]));
  assert.throws(() => gaming("", ["ffxiv.exe"]));
  assert.throws(() => cpuDelta({ at: 0, totalMs: 1, idleMs: 1 }, { at: 5000, totalMs: 2, idleMs: 2 }));
  const grant = { runId: "f".repeat(48), exclusive: true, deviceUuid: uuid, isolation: "AppContainer-stdio", expiresMs: 2000, stop: false };
  const reading = { ...clean, cpuPercent: 11, ramPercent: 50, gameplay: false, issuedMs: 1000 };
  assert(!decide(reading, grant, true, 1100).stop);
  for (const change of [{ competingJobs: 1 }, { gameplay: true }, { issuedMs: 0 }, { cpuPercent: undefined }])
    assert(decide({ ...reading, ...change }, grant, true, 1100).stop);
  assert(decide(reading, { runId: grant.runId }, true, 1100).stop);
  assert(decide(reading, grant, true, 2100).stop);
});

test("scoped model import rejects corrupt, oversized and extra sources", { skip: !windows }, async t => {
  const { stageModel } = require("../bench/specializer-scope");
  const dir = scratch(t), work = scratch(t);
  const data = require("../bench/specializer-tiny").tiny();
  const source = path.join(dir, "source.gguf");
  const pin = { sha256: digest(data), bytes: data.length };
  fs.writeFileSync(source, data);
  fs.writeFileSync(path.join(dir, "private"), "never copied");
  await assert.rejects(stageModel(source, work, { ...pin, bytes: 1024 ** 3 }));
  await assert.rejects(stageModel(source, work, { ...pin, sha256: "0".repeat(64) }));
  assert.deepEqual(fs.readdirSync(work), []);
  await stageModel(source, work, pin);
  assert.deepEqual(fs.readdirSync(work), ["model.gguf"]);
  await assert.rejects(stageModel(source, work, pin));
  assert.equal(digest(fs.readFileSync(path.join(work, "model.gguf"))), pin.sha256);
});

test("coding schedule keeps byte-identical rollback, separated families and bounded requests", () => {
  const schedule = require("../bench/specializer-coding").schedule();
  assert.equal(schedule.length, 12);
  assert.equal(new Set(schedule.map(row => row.family)).size, 4);
  for (let i = 0; i < 4; i++) {
    const group = schedule.slice(i * 3, i * 3 + 3);
    assert(group.every(t => t.family === group[0].family && t.split === (i < 2 ? "development" : "held")));
    assert.equal(group[0].arm, i % 2 ? "candidate" : "baseline");
    assert.equal(group[2].arm, "rollback");
    assert.deepEqual(group[2].args, group[i % 2].args);
    for (const t of group) {
      assert.equal(t.deadlineMs, 60000);
      assert.equal(t.attempts, 1);
      assert.deepEqual(t.args.slice(5), schedule[0].args.slice(5));
      assert(!t.args[4].includes("trial.json"));
    }
  }
});

test("scripted CLI actions traverse coding policy and independent AppContainer scorer", { skip: !native }, async () => {
  const { normalize, schedule, score: verifiedScore } = require("../bench/specializer-coding");
  assert.throws(() => verifiedScore(0, {}, 123), /SIGNED_CAPTURE_REQUIRED/);
  async function score(index, result, bytes) {
    const input = { mode: "coding", index, nonce: "a".repeat(48), raw: normalize(index, result, bytes) };
    const row = await require("../bench/specializer-judge").judge(input);
    require("../bench/specializer-supervisor").checkOutcome(input, row);
    return row;
  }
  const response = (index, content, length = 4) => ({
    args: schedule()[index].args, stderr: "", code: 0, ms: 10,
    stdout: Buffer.from(JSON.stringify({ prompt_tokens: [1], generated_tokens: Array(length).fill(2), generated_text: content,
      device: "Aether CPU Reference Backend", mapped_model_bytes: 123, vram_allocated_bytes: 0, moe_h2d_transfers: 0 })).toString("base64"),
  });
  const ok = await score(0, response(0, "R P E1"), 123);
  assert(ok.passed && ok.actions[0] === "self_work__read");
  assert.equal((await score(0, response(0, "F P E2"), 123)).exitCode, 1);
  assert.equal((await score(0, response(0, "F P E1", 64), 123)).error, "INCOMPLETE");
  assert.equal((await score(0, response(0, "F P E1; exit"), 123)).error, "INVALID_ACTION");
  await assert.rejects(score(0, response(1, "F P E1"), 123));
});

test("frozen coding schedule and trusted upstream model reject drift before launch", () => {
  const { frozen, schedulePin, preflight, model, reconstruct } = require("../bench/specializer-capture");
  assert.equal(digest(JSON.stringify(frozen())), schedulePin);
  assert.equal(schedulePin, "942fcc24d22afa4dcfb57ceb755217582f2dd37e83a65b6f066a0f9c8d0e7301");
  const pointer = "version https://git-lfs.github.com/spec/v1\noid sha256:" + model.sha256 + "\nsize " + model.bytes + "\n";
  assert.equal(require("node:crypto").createHash("sha1").update("blob " + pointer.length + "\0" + pointer).digest("hex"), model.blob);
  assert.throws(() => preflight({}), /HANDOFF_REQUIRED/);
  const result = { args: frozen()[0].args, ms: 60000, pid: 1, scripted: true, stderr: "", code: 0 };
  assert.throws(() => reconstruct("coding-fixture", 0, result, "a".repeat(48)));
  assert.throws(() => reconstruct("coding", 0, { ...result, ms: 1 }, "a".repeat(48)));
});

test("signed scripted coding capture enforces matrix, holdout reservation and rollback", { skip: !native }, t => {
  const { authenticate, held } = require("../bench/specializer-capture");
  const home = scratch(t);
  t.mock.method(os, "homedir", () => home);
  const out = path.join(home, "coding");
  const mode = "coding-fixture";
  const log = execFileSync(process.execPath, [require.resolve("../bench/specializer-supervisor"), "capture", mode, out],
    { encoding: "utf8", env: { ...process.env, USERPROFILE: home }, windowsHide: true, timeout: 120000 });
  const pin = /^SUPERVISOR_PIN ([0-9a-f]{64})$/m.exec(log)[1];
  const rows = authenticate(mode, out, pin);
  assert.equal(rows.length, 12);
  const { summary } = require("../bench/specializer-capture");
  const mismatch = structuredClone(rows);
  mismatch[2].result.stdout = rows[1].result.stdout;
  assert.equal(summary(mismatch).verdict, "rollback-mismatch");
  assert.equal(summary(mismatch).active, "baseline");
  const tie = structuredClone(rows);
  for (const row of tie) row.outcome.passed = true;
  assert.equal(summary(tie).verdict, "no-strict-gain");
  assert.equal(summary(tie).active, "baseline");
  const rawFile = path.join(out, "responses.jsonl");
  const signed = fs.readFileSync(rawFile);
  fs.writeFileSync(rawFile, signed.toString().replace("generate", "serve"));
  assert.throws(() => authenticate(mode, out, pin));
  fs.writeFileSync(rawFile, signed);
  const marker = path.join(out, "closed");
  const closed = fs.readFileSync(marker, "utf8");
  const decision = JSON.parse(JSON.parse(closed).payload).decision;
  assert(decision.rollbackMatched && decision.regression && !decision.improved && decision.active === "baseline");
  assert.throws(() => require("../bench/specializer-attestation").reserveHoldouts(held(mode), "e".repeat(48)), /EEXIST/);
  assert.throws(() => authenticate("coding", out, pin));
  assert.throws(() => authenticate(mode, out, "0".repeat(64)));
  fs.writeFileSync(marker, closed.replace("baseline", "candidate"));
  assert.throws(() => authenticate(mode, out, pin));
  fs.writeFileSync(marker, closed);
  const file = path.join(out, "capture.jsonl");
  const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
  for (const mutate of [
    a => a.pop(), a => a[2] = a[1], a => [a[1], a[2]] = [a[2], a[1]],
    a => a[1] = a[1].replace("60000", "60001"),
    a => a[1] = a[1].replace(rows[0].result.stdout, rows[1].result.stdout),
  ]) {
    const changed = [...lines];
    mutate(changed);
    assert.notDeepEqual(changed, lines);
    fs.writeFileSync(file, changed.join("\n") + "\n");
    assert.throws(() => authenticate(mode, out, pin));
  }
});

test("coding CPU authorization requires explicit unexpired release and measured safe CPU, RAM and gameplay", { skip: !windows }, t => {
  const { cpuDecision } = require("../bench/specializer-guard");
  const { externalGuard } = require("../bench/specializer-watchdog");
  const crypto = require("node:crypto");
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const config = { runId: "1".repeat(48), bundlePin: "2".repeat(64), schedulePin: "3".repeat(64),
    guardFile: path.join(scratch(t), "heartbeat"), guardKey: publicKey.export({ type: "spki", format: "pem" }) };
  const grant = { ...config, scope: "coding-cpu", release: true, isolation: "AppContainer-stdio",
    expiresMs: 3000, cpuCeiling: 75, stop: false };
  const measured = { issuedMs: 1000, gameplay: false, cpuPercent: 20, ramPercent: 50 };
  const read = externalGuard(config, true);
  function publish(row) {
    const payload = JSON.stringify(row);
    const signature = crypto.sign(null, Buffer.from(payload), privateKey).toString("base64");
    fs.writeFileSync(config.guardFile, JSON.stringify({ payload, signature }));
  }
  assert.throws(() => read(true, 1000));
  const good = cpuDecision(measured, grant, 1000);
  publish(good);
  assert.equal(JSON.parse(read(true, 1000).payload).domain, "mana-coding-cpu-v1");
  assert.throws(() => read(false, 2000));
  assert.throws(() => externalGuard(config)(true, 1000));
  for (const change of [{ release: false }, { expiresMs: 1100 }, { gameplay: true }, { cpuPercent: 75 },
    { ramPercent: 78 }, { bundlePin: "wrong" }, { isolation: undefined }, { runId: "wrong" }, { stop: true }]) {
    publish({ ...good, issuedMs: 1100, ...change });
    assert.throws(() => read(false, 1100));
  }
  assert(cpuDecision(measured, { ...grant, release: false }, 1100).stop);
  assert(cpuDecision({ ...measured, cpuPercent: 90 }, grant, 1100).stop);
});

test("disjoint compatibility probe fails on wrong tokenization, missing EOS, cap, non-CPU and timeout", () => {
  const { model, checkTokens, diagnostic, limits, frozen } = require("../bench/specializer-capture");
  const args = diagnostic();
  assert(!frozen().some(t => t.args[4] === args[4]));
  const base = { prompt_tokens: [151644, 882, 198, 22, 151645, 198, 151644, 77091, 198],
    generated_tokens: [22, 151645], generated_text: "7", device: "Aether CPU Reference Backend",
    mapped_model_bytes: model.bytes, vram_allocated_bytes: 0, moe_h2d_transfers: 0 };
  const result = changes => ({ args, code: 0, stderr: "", ms: 12, stdout: Buffer.from(JSON.stringify({ ...base, ...changes })).toString("base64") });
  checkTokens(result({}), true);
  for (const changes of [{ prompt_tokens: [22] }, { generated_tokens: [22] }, { generated_tokens: Array(64).fill(22) },
    { device: "CUDA" }, { vram_allocated_bytes: 1 }, { mapped_model_bytes: 4 }]) {
    assert.throws(() => checkTokens(result(changes), true));
  }
  assert.throws(() => checkTokens({ ...result({}), ms: limits.armMs }, true));
  assert.equal(limits.totalMs, limits.setupMs + limits.diagnosticMs + 12 * (limits.armMs + limits.judgeMs) +
    limits.cleanupMs + limits.closeMs);
});
