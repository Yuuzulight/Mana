"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual: equal } = require("node:util");
const { hash, proposals } = require("./bench/specializer-policy");
const { proposalPayload } = require("./issue-proposals");

const ACTION = "local-agent-proposal-review";
const phases = new Set(["observe", "interact", "read", "plan", "edit", "terminal", "review", "finish"]);
const reasons = new Map([["action_failed", "native-action"], ["test_failed", "native-test"], ["review_failed", "native-review"]]);
const validNumber = n => Number.isSafeInteger(n) && n > 0 && n <= 32;
function valid(e) {
  return e && typeof e.run === "string" && /^[a-f0-9]{64}$/.test(e.run) && phases.has(e.phase) &&
    reasons.has(e.code) && (e.code !== "test_failed" || e.phase === "terminal") &&
    (e.code !== "review_failed" || ["review", "finish"].includes(e.phase)) && validNumber(e.step) &&
    Array.isArray(e.refs) && e.refs.length > 0 && e.refs.length <= 6 &&
    new Set(e.refs).size === e.refs.length && e.refs.every((n, i) => validNumber(n) && n < e.step && (!i || e.refs[i - 1] < n));
}
function project(event) {
  if (!event || !equal(Object.keys(event).sort(), ["code", "evidenceRefs", "phase", "runId", "stepId"])) return;
  const { runId, stepId, phase, code, evidenceRefs } = event;
  if (typeof runId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(runId) ||
      !Array.isArray(evidenceRefs) || evidenceRefs.length > 6) return;
  function step(id) {
    if (typeof id !== "string" || !id.startsWith(runId + "/") || id.length > 53) return;
    const suffix = id.slice(37);
    if (/^[1-9]\d*$/.test(suffix)) return Number(suffix);
  }
  const evidence = { run: hash(runId), phase, code, step: step(stepId), refs: Array.from(evidenceRefs, step) };
  if (valid(evidence)) return evidence;
}

function proofOf(e) {
  return "Run SHA256(JSON UUID) " + e.run + ", step " + e.step + ", preceding steps " + e.refs.join(", ");
}
function draft(e) {
  const id = hash(["native-v1", e.run, e.phase, e.code]);
  const signal = { group: id, route: "tool-code-proposal", reason: reasons.get(e.code) };
  const [candidate] = proposals([signal]);
  const proof = proofOf(e);
  const payload = proposalPayload("Local agent " + e.phase + " / " + e.code,
    candidate.proposal + "\nEvidence: " + proof + "\nReview only. No activation or filing.");
  return { id, signal, evidence: e, payload };
}

// Hold SQLite's OS-backed writer lock for the host lifetime, including human review.
// No PID checks, stale timeouts or lock-file deletion. Process death releases the lock.
const owners = new WeakSet();
function acquire(file, gate) {
  if (owners.has(gate)) throw new Error("AGENT_GATE_IN_USE");
  const lock = path.join(path.dirname(file), ".agent-proposals-owner.sqlite");
  const db = new (require("node:sqlite").DatabaseSync)(lock);
  try {
    db.exec("BEGIN IMMEDIATE");
    owners.add(gate);
  } catch {
    db.close();
    throw new Error("AGENT_DIRECTORY_BUSY");
  }
  return () => { db.close(); owners.delete(gate); };
}
function createAgentFailureProposals({ file, approvalGate }) {
  if (!path.isAbsolute(file)) throw new Error("Private absolute proposal path required");
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  file = path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
  const release = acquire(file, approvalGate);
  let closed = false;
  const pending = new Map();
  function close() {
    if (closed) return;
    closed = true;
    for (const request of pending.values()) withdraw(request).catch(() => {});
    pending.clear();
    release();
  }
  function list() {
    if (closed) throw new Error("AGENT_HOST_CLOSED");
    if (!fs.existsSync(file)) return [];
    let rows;
    try {
      if (fs.statSync(file).size > 512 * 1024) throw Error();
      rows = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!Array.isArray(rows) || rows.length > 200 || new Set(rows.map(r => r.id)).size !== rows.length) throw Error();
      for (const r of rows) {
        const e = r.evidence;
        if (!valid(e) || !equal(Object.keys(e).sort(), ["code", "phase", "refs", "run", "step"]) ||
            !["needs-review", "reviewed", "denied", "revoked"].includes(r.status) ||
            !equal(r, { ...draft(e), status: r.status })) throw Error();
      }
    } catch { throw new Error("INVALID_AGENT_PROPOSAL_STORE"); }
    return rows;
  }
  function save(rows) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + "." + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify(rows), { flag: "wx", mode: 0o600, flush: true });
    fs.renameSync(tmp, file);
  }
  function update(id, status) {
    const rows = list(), row = rows.find(r => r.id === id);
    if (!row || row.status === "revoked" || (status !== "revoked" && row.status !== "needs-review")) return false;
    row.status = status;
    save(rows);
    return true;
  }
  function approve(payload) {
    if (closed) throw new Error("STALE_AGENT_PROPOSAL");
    const row = list().find(r => r.id === payload?.id);
    const current = pending.get(row?.id);
    if (!current || !equal(payload, { id: row.id, generation: current.generation, ...row.payload }) ||
        !update(row.id, "reviewed"))
      throw new Error("STALE_AGENT_PROPOSAL");
    return "Reviewed locally. No action taken.";
  }
  try { approvalGate.registerExecutor(ACTION, approve); }
  catch (error) { close(); throw error; }
  function review(id) {
    const row = list().find(r => r.id === id);
    if (!row || row.status !== "needs-review" || pending.has(id)) return false;
    const key = ACTION + ":" + row.payload.digest;
    const request = { key, generation: randomUUID(), controller: new AbortController() };
    pending.set(id, request);
    // Keep the decision waiter off the agent's critical path. Restart requires explicit re-review.
    Promise.resolve().then(() => {
      if (pending.get(id) !== request) return;
      return approvalGate.requestApproval(ACTION, {
        summary: "Review local draft only. " + row.payload.title + "\n" + row.payload.body,
        payload: { id, generation: request.generation, ...row.payload }, signal: request.controller.signal,
        grantKey: key, forceReview: true, wait: true,
      });
    }).then(result => {
      if (pending.get(id) !== request) return;
      if (result?.denied || ["blocked", "denied"].includes(result?.status)) update(id, "denied");
    }).catch(() => { /* Store remains needs-review if the gate is unavailable. */ })
      .finally(() => { if (pending.get(id) === request) pending.delete(id); });
    return true;
  }
  async function withdraw(current) {
    current.controller.abort();
    // Older approval gates ignore signal. Withdraw the exact pending generation there too.
    const request = approvalGate.listPending().find(r =>
      r.actionType === ACTION && r.grantKey === current.key && r.payload?.generation === current.generation);
    if (request) await approvalGate.decide(request.id, "deny");
  }
  async function rollback(id) {
    if (!update(id, "revoked")) return false;
    const current = pending.get(id);
    pending.delete(id);
    if (current) await withdraw(current);
    return true;
  }
  async function onAgentFailure(event) {
    try {
      const e = project(event);
      if (!e) return { status: "ignored" };
      const row = { ...draft(e), status: "needs-review" };
      const rows = list();
      if (rows.some(r => r.id === row.id)) return { status: "duplicate", id: row.id };
      if (rows.length >= 200) return { status: "full" };
      save([...rows, row]);
      review(row.id);
      return { id: row.id, status: row.status };
    } catch { return { status: "unavailable" }; }
  }
  // Explicit local export only. A future filing must still pass findRelated and its own approval.
  function reviewedDraft(id) {
    const row = list().find(r => r.id === id && r.status === "reviewed");
    if (!row) return null;
    const [{ proposal: body }] = proposals([row.signal]);
    return { title: row.payload.title, body, evidence: [proofOf(row.evidence)] };
  }
  return { onAgentFailure, list, review, rollback, reviewedDraft, close };
}
module.exports = { createAgentFailureProposals, ACTION };
