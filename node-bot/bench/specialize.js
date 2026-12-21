"use strict";

const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { createApprovalGate } = require("../approval-gate");
const { createLessons } = require("../self-work-lessons");
const { mac } = require("./specializer-receipt");
const { hints, hash, verify, ingest, variants, promptFor, baseline, validateInputs, proposals } = require("./specializer-policy");

function read(dir) {
  const run = JSON.parse(fs.readFileSync(path.join(dir, "execution.json")));
  verify(run);
  return run;
}
function store(dir, approvalGate) {
  return createLessons({ file: path.join(dir, "specialist-lessons.json"), approvalGate });
}
function binding(dir, run) {
  return [fs.realpathSync(dir), run.scope, run.identity, hash(run), hints[run.decision.eligible]];
}
function tombstone(run) {
  return path.join(require("node:os").homedir(), ".mana", "specializer", "revoked-" + hash([run.scope, run.trial]));
}
function isRevoked(dir, run) {
  const old = path.join(path.dirname(tombstone(run)), mac("revoked", binding(dir, run)));
  return fs.existsSync(tombstone(run)) || fs.existsSync(old);
}
function active(dir, model, scope = "numeric") {
  try {
    const run = read(dir);
    assert.deepEqual(run.model, model);
    if (run.scope !== scope) return baseline;
    if (isRevoked(dir, run)) return baseline;
    if (model !== "fixture") assert.deepEqual(run.identity, require("./specializer-attestation").authority());
    assert.equal(fs.readFileSync(path.join(dir, "approval.mac"), "utf8"), mac("approved", binding(dir, run)));
    const lessons = store(dir);
    const id = run.decision.eligible;
    const [entry] = lessons.list();
    if (id && entry.title === hash(run) && entry.status === "promoted" && entry.rule === hints[id]) return id;
  } catch { /* Missing or damaged evidence always falls back. */ }
  return baseline;
}
function rollback(dir) {
  // Revocation must work even if the signing service and history are offline.
  const run = JSON.parse(fs.readFileSync(path.join(dir, "execution.json")));
  const { receipt, ...body } = run;
  assert.equal(receipt, mac("execution", body));
  assert(/^[a-f0-9]{48}$/.test(run.trial));
  fs.mkdirSync(path.dirname(tombstone(run)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tombstone(run), "revoked");
  const lessons = store(dir);
  const [entry] = lessons.list();
  assert(entry, "No specialist lesson in this directory");
  if (entry.status === "promoted" || entry.status === "open") {
    const reversal = lessons.record({ issue: 2, title: "Return to baseline" }, "needs-you", "Operator rollback");
    assert(lessons.supersede(entry.id, reversal.id).ok);
  }
  return baseline;
}

async function start(dir, signals, model, confirm, scope = "numeric", bridge) {
  if (model !== "fixture" && model.name !== "cpu-fixture" && confirm && confirm !== review) throw new Error("HUMAN_REVIEW_REQUIRED");
  if (scope !== "numeric" && !(model === "fixture" && scope === "coding")) throw new Error("WRONG_SCOPE");
  validateInputs(signals, model);
  fs.mkdirSync(dir); // New private experiment only. Never overwrite a decision.
  fs.writeFileSync(path.join(dir, "routes.json"), JSON.stringify({ signals, proposals: proposals(signals) }, null, 2));
  if (!variants(signals).length) return { active: baseline, signals };
  const run = await require("./specializer-run").experiment(signals, model, scope, bridge);
  fs.writeFileSync(path.join(dir, "execution.json"), JSON.stringify(run, null, 2));
  assert.deepEqual(read(dir), run);
  const gate = createApprovalGate({ dataDir: dir, contentScanEnabled: true });
  const lessons = store(dir, gate);
  const lesson = lessons.record({ issue: 1, title: hash(run) }, "needs-you", JSON.stringify(run.decision));
  const id = run.decision.eligible;
  if (id && confirm) {
    const pending = await lessons.promote(lesson.id, hints[id]);
    assert.equal(pending.status, "pending");
    const allowed = await confirm({ scope, model, identity: run.identity, decision: run.decision, hint: hints[id], digest: hash(run) });
    assert.deepEqual(read(dir), run);
    if (model !== "fixture") assert.deepEqual(run.identity, require("./specializer-attestation").authority());
    const approve = allowed === true && !isRevoked(dir, run);
    const result = await gate.decide(pending.requestId, approve ? "allow-once" : "deny");
    assert.equal(result.status, approve ? "approved" : "denied");
    if (approve && !isRevoked(dir, run)) {
      fs.writeFileSync(path.join(dir, "approval.mac"), mac("approved", binding(dir, run)), { flag: "wx" });
    }
  }
  return { decision: run.decision, active: active(dir, model, scope) };
}

async function review(details) {
  assert(process.stdin.isTTY && process.stdout.isTTY, "Interactive approval required");
  console.log(details);
  const terminal = require("node:readline/promises").createInterface({ input: process.stdin, output: process.stdout });
  try {
    const challenge = "ACTIVATE numeric " + details.digest.slice(0, 16);
    return await terminal.question("Type " + challenge + " to approve this model and backend > ") === challenge;
  } finally { terminal.close(); }
}

async function main([command, dir, input, port, name, option, bridgeDir, pin]) {
  if (command === "inspect") {
    const signals = ingest(dir);
    return { signals, proposals: proposals(signals), candidates: variants(signals) };
  }
  if (command === "verify") return read(dir).decision;
  if (command === "self-work") return require("./specializer-self-work").measureAetherWork(dir);
  if (command === "rollback") return rollback(dir);
  if (command === "demo") {
    const trace = [{ name: "self_work__files", args: "fixture" }];
    const signal = require("./specializer-policy").classify({ id: "100-demo", passed: false }, trace.concat(trace));
    const result = await start(dir, [signal], "fixture", async () => true);
    assert.equal(result.active, "check-v1");
    rollback(dir);
    assert.equal(active(dir, "fixture"), baseline);
    return { fixture: result, afterRollback: baseline };
  }
  const model = { port: Number(port), name };
  if (command === "run") return start(dir, ingest(input), model, option === "--review" ? review : null, "numeric", { out: bridgeDir, pin });
  if (command === "solve") {
    validateInputs([], model);
    const fixture = name === "cpu-fixture";
    const id = active(dir, fixture ? "fixture" : model);
    const identity = fixture || id === baseline ? require("./specializer-attestation").authority() : read(dir).identity;
    const capture = { identity, fixture, trial: require("node:crypto").randomBytes(24).toString("hex") + ".solve." + id };
    const value = await require("./specializer-run").localAnswer(fixture ? { ...model, name: "model.gguf" } : model, promptFor({ body: input }, id), capture);
    if (fixture) return { fixture: true, id, value };
    return { id, value };
  }
  throw new Error("Expected inspect, demo, run, verify, solve, self-work or rollback");
}
if (require.main === module) main(process.argv.slice(2)).then(console.log).catch(error => {
  console.error(/^[A-Z_]{2,40}$/.test(error.message) ? error.message : "SPECIALIZER_FAILED");
  process.exitCode = 1;
});
module.exports = { start, active, rollback, read, main };
