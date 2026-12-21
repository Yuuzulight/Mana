"use strict";
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const entry = path.resolve(__dirname, "../bench/specializer-witness.ps1");
const root = path.join(require("node:os").homedir(), ".mana/probe-witness-v1");
const hash = b => crypto.createHash("sha256").update(b).digest("hex");
const id = () => crypto.randomBytes(24).toString("hex");
function run(runId, output, mode) {
  return new Promise((resolve, reject) => {
    const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", entry, runId, output, mode],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    for (const stream of [p.stdout, p.stderr]) stream.on("data", data => text += data);
    p.on("error", reject);
    p.on("close", code => resolve({ text, code }));
  });
}
function check(runId, result, passed) {
  const dir = path.join(root, runId);
  const read = file => fs.readFileSync(path.join(dir, file));
  const audit = JSON.parse(read("audit.json")), receipt = JSON.parse(read("receipt.json"));
  const pin = /WITNESS_PIN ([a-f0-9]{64})/.exec(result.text)[1];
  assert.equal(hash(read("audit.json")), pin);
  assert.equal(hash(read("receipt.json")), audit.receipt);
  for (const [file, digest] of Object.entries(receipt.pins)) assert.equal(hash(read(file)), digest);
  assert.equal(audit.active, 0);
  for (const key of ["guard", "probe", "helper", "broker"]) assert(audit.members.includes(receipt[key]));
  assert(!fs.existsSync(receipt.scratch));
  assert.equal(receipt.framingPassed, passed);
  assert.equal(receipt.exactDigitEcho, true);
  const grant = JSON.parse(read("grant.json"));
  assert(grant.stop && !grant.release);
  assert.equal(receipt.status.mode, "probe-fixture");
  console.log({ dir, pin, passed, members: audit.members.length });
}
const skip = process.platform !== "win32" || process.env.MANA_WITNESS_TEST !== "1";
test("one admission across concurrent destinations and later replay", { skip }, async () => {
  const runId = id();
  const attempts = await Promise.all(["out-a", "out-b"].map(name => run(runId, name, "fixture")));
  const wins = attempts.filter(r => !r.code);
  assert.equal(wins.length, 1, JSON.stringify(attempts));
  assert(attempts.some(r => r.code && /RUN_SPENT/.test(r.text)));
  check(runId, wins[0], true);
  assert.match((await run(runId, "out-c", "bad")).text, /RUN_SPENT/);
  assert(!fs.existsSync(path.join(root, runId, "out-c")));
});
test("missing EOS closes grant and consumes ID despite digit echo", { skip }, async () => {
  const runId = id();
  const r = await run(runId, "out-fail", "bad");
  assert.equal(r.code, 1, r.text);
  check(runId, r, false);
  assert.match((await run(runId, "out-retry", "fixture")).text, /RUN_SPENT/);
});
