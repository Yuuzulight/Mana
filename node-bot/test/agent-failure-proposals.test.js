"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const { createApprovalGate } = require("../approval-gate");
const { createAgentFailureProposals, ACTION } = require("../agent-failure-proposals");
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-draft-"));
  const hosts = [];
  t.after(() => {
    hosts.forEach(host => host.close());
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const file = path.join(dataDir, "drafts.json");
  function open() {
    const gate = createApprovalGate({ dataDir });
    const host = { ...createAgentFailureProposals({ file, approvalGate: gate }), gate };
    hosts.push(host);
    return host;
  }
  const runId = randomUUID();
  const event = { runId, stepId: runId + "/4", phase: "terminal", code: "test_failed",
    evidenceRefs: [runId + "/1", runId + "/2", runId + "/3"] };
  return { open, file, event, ...open() };
}

test("native test failure produces one evidence-bound local draft across retries and restart", async t => {
  const x = setup(t);
  const [a, b] = await Promise.all([x.onAgentFailure(x.event), x.onAgentFailure({ ...x.event, stepId: x.event.runId + "/6" })]);
  assert.equal(a.status, "needs-review");
  assert.equal(b.status, "duplicate");
  const [request] = x.gate.listPending();
  assert.equal(request.actionType, ACTION);
  assert(request.forceReview);
  assert.match(request.payload.body, /preceding steps 1, 2, 3/);
  assert.equal(x.list()[0].signal.route, "tool-code-proposal");
  assert(!fs.readFileSync(x.file, "utf8").includes(x.event.runId));
  assert.throws(x.open, /AGENT_DIRECTORY_BUSY/);
  x.close();
  const y = x.open();
  assert.equal((await y.onAgentFailure(x.event)).status, "duplicate");
  assert.deepEqual(y.gate.listPending(), []);
  assert.equal(y.reviewedDraft(a.id), null);
  assert(y.review(a.id));
  await tick();
  const [r] = y.gate.listPending();
  assert.notEqual(request.payload.generation, r.payload.generation);
  assert.deepEqual(x.gate.listPending(), []);
  const fresh = r.payload;
  r.payload = request.payload;
  await assert.rejects(y.gate.decide(r.id, "allow-once"), /STALE_AGENT_PROPOSAL/);
  r.payload = fresh;
  assert.equal(y.list()[0].status, "needs-review");
  await y.gate.decide(r.id, "always-allow");
  assert.equal(y.list()[0].status, "reviewed");
  assert.match(y.reviewedDraft(a.id).evidence[0], /preceding steps 1, 2, 3/);
  assert(await y.rollback(a.id));
  assert.equal(y.reviewedDraft(a.id), null);
  assert.equal(y.list()[0].status, "revoked");
  assert.equal((await y.onAgentFailure(x.event)).status, "duplicate");
});

test("deny, pending rollback and payload substitution fail closed", async t => {
  const x = setup(t);
  const a = await x.onAgentFailure({ ...x.event, code: "action_failed", phase: "edit" });
  const [r] = x.gate.listPending();
  r.payload.body = "substituted";
  await assert.rejects(x.gate.decide(r.id, "allow-once"), /STALE_AGENT_PROPOSAL/);
  assert(await x.rollback(a.id));
  assert.deepEqual(x.gate.listPending(), []);
  const b = await x.onAgentFailure({ ...x.event, code: "review_failed", phase: "finish" });
  const [next] = x.gate.listPending();
  await x.gate.decide(next.id, "deny");
  await tick();
  assert.equal(x.list().find(r => r.id === b.id).status, "denied");
  assert.equal(x.review(b.id), false);
});

test("no disclosure or proposal from malformed evidence, secrets or user decisions", async t => {
  const x = setup(t), secret = "sk-secret-value";
  for (const patch of [{ runId: secret }, { code: secret }, { phase: secret }, { extra: secret },
    { stepId: secret }, { evidenceRefs: [secret] }, { evidenceRefs: [] }, { evidenceRefs: new Array(3) },
    { evidenceRefs: [randomUUID() + "/1"] }, { evidenceRefs: [x.event.stepId] }, { stepId: x.event.runId + "/33" },
    { evidenceRefs: x.event.evidenceRefs.slice().reverse() }, { phase: "edit" },
    ...["cancelled", "approval_denied", "approval_expired", "target_changed"].map(code => ({ code }))]) {
    assert.deepEqual(await x.onAgentFailure({ ...x.event, ...patch }), { status: "ignored" });
  }
  assert(!fs.existsSync(x.file));
  assert.deepEqual(x.gate.listPending(), []);
  fs.writeFileSync(x.file, secret);
  assert.equal((await x.onAgentFailure(x.event)).status, "unavailable");
  assert.equal(fs.readFileSync(x.file, "utf8"), secret);
});

test("two processes contend, recover a pending review after death and preserve revocation", { timeout: 15000 }, async t => {
  const { fork } = require("node:child_process");
  const { once } = require("node:events");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-draft-race-"));
  const children = [];
  async function terminate(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  t.after(async () => {
    for (const child of children) await terminate(child);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  async function start() {
    const child = fork(path.join(__dirname, "fixtures/agent-proposal-owner.cjs"), [dataDir],
      { execArgv: [], windowsHide: true });
    children.push(child);
    assert.equal((await once(child, "message"))[0], "ready");
    return child;
  }
  async function send(child, op, args = {}) {
    const reply = once(child, "message");
    child.send({ op, ...args });
    return (await reply)[0];
  }
  const a = await start(), b = await start();
  const race = await Promise.all([send(a, "open"), send(b, "open")]);
  assert.deepEqual(race.map(r => r.result || r.error).sort(), ["AGENT_DIRECTORY_BUSY", "owner"]);
  const [owner, other] = race[0].result ? [a, b] : [b, a];
  const runId = randomUUID();
  const event = { runId, stepId: runId + "/3", phase: "edit", code: "action_failed", evidenceRefs: [runId + "/1"] };
  const first = await send(owner, "insert", { event });
  const id = first.result.id;
  assert.equal(first.pending.length, 1);
  assert.equal((await send(other, "open")).error, "AGENT_DIRECTORY_BUSY");
  assert.equal((await send(owner, "review", { id })).result, false);
  await terminate(owner);
  const resumed = await send(other, "open");
  assert.equal(resumed.rows[0].status, "needs-review");
  assert.deepEqual(resumed.pending, []);
  assert.equal((await send(other, "insert", { event })).result.status, "duplicate");
  const review = await send(other, "review", { id });
  assert.equal(review.pending.length, 1);
  assert.notEqual(review.pending[0].payload.generation, first.pending[0].payload.generation);
  const challenger = await start();
  const [revoked, denied] = await Promise.all([send(other, "revoke", { id }), send(challenger, "open")]);
  assert.equal(denied.error, "AGENT_DIRECTORY_BUSY");
  assert.deepEqual(revoked.pending, []);
  assert.equal((await send(other, "approve", { id: review.pending[0].id })).result, null);
  const second = await send(other, "insert", { event: { ...event, phase: "terminal", code: "test_failed" } });
  assert.equal(second.rows.length, 2);
  await terminate(other);
  const after = await send(challenger, "open");
  assert.deepEqual(after.rows.map(r => r.status), ["revoked", "needs-review"]);
  assert.equal((await send(challenger, "review", { id })).result, false);
});
