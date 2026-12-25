const test = require("node:test");
const assert = require("node:assert/strict");
const { executePanel } = require("../panel");

for (const op of ["click", "fill", "select", "navigate"]) {
  test(op + " requires explicit approval, unchanged ownership and target", async () => {
    const lifetime = new AbortController();
    const calls = [];
    const url = "https://example.org/";
    const element = { reference: "e1", role: "textbox", name: "Search", value: "private" };
    const raw = { url, elements: [element], text: "private" };
    const client = {
      snapshot: async () => raw, evaluate: async () => false,
      [op]: async (...args) => { calls.push(args); },
    };
    let decide;
    let approvals = 0;
    const gate = { requestApproval: async (_, options) => {
      approvals++;
      assert.equal(options.forceReview, true);
      assert.equal(options.wait, true);
      assert.equal(options.signal, lifetime.signal);
      assert.ok(!JSON.stringify(options).includes("private"));
      return decide();
    } };
    const run = action => executePanel({ action, signal: lifetime.signal, client, active: "p", gate,
      guard: () => lifetime.signal.throwIfAborted() });
    const { snapshot } = await run({ op: "snapshot", pageId: "p" });
    assert.ok(!JSON.stringify(snapshot).includes("private"));
    const action = { op, pageId: "p", url, revision: snapshot.revision, ref: "e1", value: "private" };
    for (const patch of [{ pageId: "q" }, { op: "evaluate" }, { url: "javascript:alert(1)" }, { url: "https://u:p@test.org/" }])
      assert.equal((await run({ ...action, ...patch })).ok, false);
    if (op !== "navigate") {
      for (const patch of [{ disabled: true }, { type: "password" }, { sensitive: true }, { name: "changed" }]) {
        raw.elements = [{ ...element, ...patch }];
        assert.equal((await run(action)).ok, false);
      }
      raw.elements = [element];
    }
    assert.equal(approvals, 0);
    const approved = { status: "approved", result: true };
    for (const outcome of [{ status: "pending" }, { status: "blocked" }, { ...approved, guardianCleared: true }]) {
      decide = () => outcome;
      assert.equal((await run(action)).code, "approval_required");
    }
    decide = () => { raw.url += "?changed"; return approved; };
    assert.equal((await run(action)).code, "stale_reference");
    raw.url = url;
    assert.equal(calls.length, 0);
    decide = () => approved;
    assert.equal((await run(action)).ok, true);
    assert.equal(calls[0][0], "p");
    assert.equal(calls[0][1], op === "navigate" ? url : "e1");
    assert.equal(calls[0].at(-1).signal, lifetime.signal);
    decide = () => { lifetime.abort(); return approved; };
    await assert.rejects(run(action), { name: "AbortError" });
    assert.equal(calls.length, 1);
  });
}
