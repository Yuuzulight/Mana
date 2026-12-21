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
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const file = path.join(dataDir, "drafts.json");
  function open() {
    const gate = createApprovalGate({ dataDir });
    return { ...createAgentFailureProposals({ file, approvalGate: gate }), gate };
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
  const y = x.open();
  assert.equal((await y.onAgentFailure(x.event)).status, "duplicate");
  assert.deepEqual(y.gate.listPending(), []);
  assert.equal(y.reviewedDraft(a.id), null);
  assert(y.review(a.id));
  await tick();
  const [r] = y.gate.listPending();
  await y.gate.decide(r.id, "always-allow");
  assert.equal(x.open().list()[0].status, "reviewed");
  assert.match(y.reviewedDraft(a.id).evidence[0], /preceding steps 1, 2, 3/);
  assert(await y.rollback(a.id));
  assert.equal(y.reviewedDraft(a.id), null);
  assert.equal(x.open().list()[0].status, "revoked");
  await assert.rejects(x.gate.decide(request.id, "allow-once"), /STALE_AGENT_PROPOSAL/);
  assert.equal((await x.onAgentFailure(x.event)).status, "duplicate");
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
  assert.equal(x.open().list().find(r => r.id === b.id).status, "denied");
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
