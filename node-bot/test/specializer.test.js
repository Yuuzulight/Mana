"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { ingest, classify, verify, validateInputs, hash, score, tasks, baseline } = require("../bench/specializer-policy");
const { start, active, rollback, read } = require("../bench/specialize");
const { requestValue } = require("../bench/specializer-run");

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "specialist-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const failed = { id: "101-sample", passed: false };
const signal = classify({ ...failed, rounds: 35, maxRounds: 35 });

test("real report layout, duplicate traces, secrets and evidence routing", t => {
  const dir = scratch(t);
  const row = { ...failed, summary: "secret", failure: "tests fail" };
  fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify({ results: [row, row] }));
  const call = { name: "self_work__read", args: "secret", result: "private path" };
  fs.writeFileSync(path.join(dir, row.id + ".trace.jsonl"), [call, call].map(c => JSON.stringify(c)).join("\n"));
  assert.deepEqual(ingest(dir), [{ route: "prompt", reason: "repeat", group: hash("101") }]);
  assert.equal(classify({ ...failed, harnessErrors: ["error"] }).route, "tool-code-proposal");
  assert.equal(classify({ ...failed, diff: { files: ["source"] }, lastTestPassed: true, hiddenTail: "failed" }).route, "defer-weight-tuning");
  assert.equal(classify(row).route, "insufficient");
  assert.equal(classify({ passed: true }), null);
  assert.throws(() => validateInputs([signal, signal], "fixture"));
  assert.throws(() => validateInputs([{ ...signal, group: hash("mask") }], "fixture"));
});

test("Aether protocol uses fixed loopback, rejects redirects, truncated and unsafe output", async t => {
  const model = { port: 8100, name: "tiny" };
  let calls = 0;
  let reply = { model: "tiny", choices: [{ finish_reason: "stop", message: { content: "23" } }] };
  t.mock.method(global, "fetch", async (url, init) => {
    calls++;
    assert.equal(url, "http://127.0.0.1:8100/v1/chat/completions");
    assert.equal(init.redirect, "error");
    const body = JSON.parse(init.body);
    assert.deepEqual([body.temperature, body.seed, body.max_tokens], [0, 42, 64]);
    return Response.json(reply);
  });
  assert.equal(await requestValue(model, "prompt"), 23);
  reply.choices[0].finish_reason = "length";
  await assert.rejects(requestValue(model, "prompt"));
  reply.choices[0].finish_reason = "stop";
  reply.choices[0].message.content = "1; throw Error()";
  await assert.rejects(requestValue(model, "prompt"));
  await assert.rejects(requestValue({ ...model, port: "8100@example.com" }, "prompt"));
  assert.equal(calls, 3);
});

test("fixture executes real edits, hidden tests, one-shot approval, rollback and independent rejection", async t => {
  const dir = path.join(scratch(t), "experiment");
  const result = await start(dir, [signal], "fixture", async () => {
    assert.equal(active(dir, "fixture"), baseline);
    return true;
  });
  assert.equal(result.active, "check-v1");
  assert.equal(active(dir, { port: 8100, name: "tiny" }), baseline);
  const run = read(dir);
  assert.deepEqual(run.decision.held.totals, [0, 2]);
  for (const mutate of [
    r => r.held.pop(), r => r.dev.reverse(), r => r.held[1].exit = 1,
    r => r.dev[1].budget.seed++, r => r.dev[0].tools.push("shell"),
    r => r.held[1].file = "../server.js", r => r.held[0].group = "capacity",
    r => r.dev[1].change.push("+eval()"), r => r.held[1].observed = "observed=0",
    r => r.decision.dev.totals[1]++, r => r.published = true, r => delete r.decision,
  ]) {
    const copy = structuredClone(run);
    mutate(copy);
    assert.throws(() => verify(copy));
  }
  const tied = structuredClone(run.dev);
  const ids = tied.slice(0, 3).map(row => row.id);
  function change(row, value, exit) {
    Object.assign(row, { value, exit, observed: "observed=" + value,
      change: ["-module.exports = -1;", "+module.exports = " + value + ";"] });
  }
  change(tied[2], 0, 1);
  assert.equal(score(tied, tasks.slice(0, 2), ids, "fixture").winner, null);
  change(tied[5], 0, 1);
  assert.deepEqual(score(tied, tasks.slice(0, 2), ids, "fixture").regressions, ["check-v1"]);
  rollback(dir);
  assert.equal(active(dir, "fixture"), baseline);
  await assert.rejects(start(dir, [signal], "fixture"), /EEXIST/);
});

test("denial keeps the baseline", async t => {
  const dir = path.join(scratch(t), "denied");
  const result = await start(dir, [signal], "fixture", async () => false);
  assert.equal(result.active, baseline);
});
