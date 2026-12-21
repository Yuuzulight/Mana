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
  for (const collision of [{ family: "TIMEOUT" }, { body: "Set capacity to the total slots in 2 racks of 9 slots." }]) {
    fs.writeFileSync(path.join(dir, "report.json"), JSON.stringify({ results: [{ ...row, ...collision }] }));
    assert.throws(() => ingest(dir), /SOURCE_OVERLAP/);
  }
  fs.writeFileSync(path.join(dir, "report.json"), "private broken trace");
  assert.throws(() => ingest(dir), /^Error: INVALID_TRACE_JSON$/);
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
  const { scopedLoop } = require("../bench/specializer-self-work");
  const observations = [];
  const loop = scopedLoop(dir, "fixture", async (prompt, policy) => {
    await assert.rejects(policy.executeTool("shell", {}), /DENIED_ACTION/);
    await assert.rejects(policy.executeTool("coding__propose_edit", { path: "node-bot/value.js", new_text: "eval('1')" }), /DENIED_EDIT/);
    if (prompt.includes("Check units")) await policy.executeTool("self_work__files", {});
    return { content: "done" };
  }, row => observations.push(row));
  const policy = { tools: [], executeTool: async () => "ok" };
  await loop("Measure", policy, {});
  const { measureWork } = require("../bench/specializer-self-work");
  const responder = async (prompt, tools) => {
    if (prompt.includes("Check units")) {
      await tools.executeTool("self_work__files", { contains: "value.js" });
      await tools.executeTool("self_work__plan", { steps: ["Set count", "Verify"], files: ["node-bot/value.js: constant"], no_test: "provided" });
      await tools.executeTool("coding__propose_edit", { path: "node-bot/value.js", new_text: "module.exports = 36;\n", summary: "Set count" });
    }
    return { content: "done" };
  };
  assert.equal((await measureWork(dir, "fixture", responder)).passed, true);
  assert.equal(active(dir, { port: 8100, name: "tiny" }), baseline);
  const run = read(dir);
  const approval = path.join(dir, "approval.mac");
  const saved = fs.readFileSync(approval);
  fs.writeFileSync(approval, "forged");
  assert.equal(active(dir, "fixture"), baseline);
  fs.writeFileSync(approval, saved);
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
  assert.equal((await measureWork(dir, "fixture", responder)).passed, false);
  await loop("Measure", policy, {});
  assert.deepEqual(observations.map(o => [o.id, o.actions]), [["check-v1", ["self_work__files"]], [baseline, []]]);
  assert.equal(observations[1].prompt, hash("Measure"));
  assert.equal(active(dir, "fixture"), baseline);
  await assert.rejects(start(dir, [signal], "fixture"), /EEXIST/);
});

test("denial keeps the baseline", async t => {
  const dir = path.join(scratch(t), "denied");
  const result = await start(dir, [signal], "fixture", async () => false);
  assert.equal(result.active, baseline);
});
test("mixed evidence order, family leakage, parse codes and server identity", () => {
  const { variants } = require("../bench/specializer-policy");
  const { schedule, parse, identity, replay } = require("../bench/specializer-live");
  const repeat = { ...signal, reason: "repeat" };
  assert.deepEqual(variants([signal, repeat]), variants([repeat, signal]));
  assert.throws(() => schedule([["dev","pack","Add 3"], ["held","pack","Other"]]));
  assert.throws(() => schedule([["dev","pack","Add 3"], ["held","sum","Add 42!"]]));
  assert.deepEqual(parse("secret"), { error: "INVALID_JSON" });
  assert.throws(() => parse('{"model":"secret"}'), /^Error: MODEL_MISMATCH$/);
  assert.throws(() => identity({ status: "ok", model_loaded: false }, {}, []));
  assert.throws(() => replay(Array(8).fill({ key: "fake", payload: "{}", signature: "AA==" }), "forged"));
  assert.throws(() => verify({ signals: [signal], model: "fixture", version: 1, dev: [], held: [] }), /UNTRUSTED_EXECUTION/);
});

test("rollback while review is pending revokes the request", async t => {
  const dir = path.join(scratch(t), "pending");
  const result = await start(dir, [signal], "fixture", async () => {
    rollback(dir);
    return true;
  });
  assert.equal(result.active, baseline);
  assert(!fs.existsSync(path.join(dir, "approval.mac")));
});

test("bounded model choices control policy order and never execute arbitrary responses", async () => {
  const { decode, dispatch } = require("../bench/specializer-actions");
  const reply = content => JSON.stringify({ model: "model.gguf", choices: [{ finish_reason: "stop", message: { content } }] });
  assert.throws(() => decode(reply("F P E36; eval()")), /INVALID_ACTION/);
  assert.throws(() => decode(reply("F F F P E36")), /INVALID_ACTION/);
  const executed = [];
  await dispatch(decode(reply("R P E27")), { executeTool: async (name, args) => {
    if (name === "coding__propose_edit") assert.equal(args.new_text, "module.exports = 27;\n");
  } }, {}, executed);
  assert.deepEqual(executed, ["self_work__read", "self_work__plan", "coding__propose_edit"]);
});

test("signed capture replay rejects reordered or altered observations and forged binders", () => {
  const crypto = require("node:crypto");
  const { replay, schedule } = require("../bench/specializer-live");
  const pair = crypto.generateKeyPairSync("ed25519");
  const key = pair.publicKey.export({ type: "spki", format: "pem" });
  const digest = s => crypto.createHash("sha256").update(s).digest("hex");
  const pin = digest(key);
  let prior = pin;
  const identity = [{ status: "ok", model_loaded: true, model: "model.gguf", device: "NVIDIA GeForce RTX 5080 (sm_120)" },
    { model_alias: "model.gguf", model_path: "/model.gguf", default_generation_settings: { n_ctx: 4096 }, total_slots: 1 },
    { data: [{ id: "model.gguf", owned_by: "aether", loaded: true }] }];
  const records = schedule().map((request, index) => {
    const raw = JSON.stringify({ model: "model.gguf", object: "chat.completion", id: "chatcmpl-aether-123",
      choices: [{ finish_reason: "stop", message: { content: index === 0 ? "14" : "0" } }],
      usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } });
    const payload = JSON.stringify({ index, prior, request, before: identity, after: identity, response: { raw, ms: 2, headersMs: 1 } });
    prior = digest(payload);
    return { key, payload, signature: crypto.sign(null, Buffer.from(payload), pair.privateKey).toString("base64") };
  });
  assert.deepEqual(replay(records, pin).regressions, ["packing"]);
  assert.throws(() => replay(records, digest("another key")));
  assert.throws(() => replay(records.slice().reverse(), pin));
  records[0].payload += " ";
  assert.throws(() => replay(records, pin), /CAPTURE_SIGNATURE/);
});
