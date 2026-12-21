"use strict";

// Compact, bounded alternative when full tool schemas cannot fit the run window.
// Model selects the actions and integer. All paths and tool argument shapes are fixed.
const { measureWork } = require("./specializer-self-work");
const { probe, exchange } = require("./specializer-live");
const { hints } = require("./specializer-policy");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");

function requestFor(prompt) {
  const lesson = Object.values(hints).find(h => prompt.endsWith("Local experiment lesson: " + h));
  const content = ["Set value.js to export hours in one and a half days.",
    "Commands: E<number> edits, R reads, P plans, F locates. Locate and plan before editing.",
    lesson, "Reply only with space-separated commands in execution order."].filter(Boolean).join("\n");
  return JSON.stringify({ model: "model.gguf", messages: [{ role: "user", content }], seed: 42,
    temperature: 0, max_tokens: 24, stream: false, enable_thinking: false, chat_template_kwargs: { enable_thinking: false } });
}

function decode(raw) {
  let completion;
  try { completion = JSON.parse(raw); } catch { throw new Error("INVALID_JSON"); }
  if (completion?.model !== "model.gguf") throw new Error("MODEL_MISMATCH");
  const [choice] = completion.choices || [];
  if (completion.choices?.length !== 1 || choice?.finish_reason !== "stop" || choice.message?.tool_calls?.length) {
    throw new Error("INCOMPLETE");
  }
  const text = choice.message?.content;
  if (typeof text !== "string" || !/^(?:[FPR]|E(?:0|[1-9]\d{0,5}))(?: +(?:[FPR]|E(?:0|[1-9]\d{0,5}))){0,3}$/.test(text.trim())) {
    throw new Error("INVALID_ACTION");
  }
  return text.trim().split(/ +/);
}

async function dispatch(commands, policy, opts, report) {
  const path = "node-bot/value.js";
  for (const [i, command] of commands.entries()) {
    const [name, args] = command === "F" ? ["self_work__files", { contains: "value.js" }]
      : command === "R" ? ["self_work__read", { path, start_line: 1, end_line: 1 }]
      : command === "P" ? ["self_work__plan", { steps: ["Set count", "Verify"], files: [path + ": requested constant"], no_test: "Provided by the harness" }]
      : ["coding__propose_edit", { path, new_text: "module.exports = " + command.slice(1) + ";\n", summary: "Set count" }];
    opts.onRound?.(i + 1, 4);
    await policy.executeTool(name, args);
    report.push(name);
  }
  return { content: "Action sequence complete", rounds: commands.length };
}

async function capture(dir) {
  const pair = crypto.generateKeyPairSync("ed25519");
  const key = pair.publicKey.export({ type: "spki", format: "pem" });
  console.log("ACTION_PIN", crypto.createHash("sha256").update(key).digest("hex"));
  const record = { executed: [] };
  try {
    record.result = await measureWork(dir, { name: "model.gguf", port: 57670 }, async (prompt, policy, opts) => {
      record.before = await probe();
      record.body = requestFor(prompt);
      console.log("ACTION_REQUEST", Date.now(), record.body);
      record.response = await exchange("/v1/chat/completions", record.body);
      record.after = await probe();
      try { record.commands = decode(record.response.raw); }
      catch (error) { record.error = error.message; throw error; }
      return dispatch(record.commands, policy, opts, record.executed);
    });
  } catch (e) {
    record.error ||= /^[A-Z_]{2,40}$/.test(e.message) ? e.message : "POLICY_FAILED";
    process.exitCode = 1;
  }
  const payload = JSON.stringify(record);
  console.log("ACTION_CAPTURE", JSON.stringify({ key, payload,
    signature: crypto.sign(null, Buffer.from(payload), pair.privateKey).toString("base64") }));
}
async function replayAction(envelope, pin, dir) {
  const { key, payload, signature } = envelope;
  assert.equal(crypto.createHash("sha256").update(key).digest("hex"), pin);
  assert(crypto.verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64")));
  const record = JSON.parse(payload);
  const { identity } = require("./specializer-live");
  identity(...record.before);
  identity(...record.after);
  const executed = [];
  let parseError, requested = false;
  const result = await measureWork(dir, { name: "model.gguf", port: 57670 }, async (prompt, policy, opts) => {
    assert.equal(record.body, requestFor(prompt));
    requested = true;
    let commands;
    try { commands = decode(record.response.raw); }
    catch (e) { parseError = e.message; return { content: "invalid" }; }
    assert.deepEqual(commands, record.commands);
    return dispatch(commands, policy, opts, executed);
  });
  assert(requested);
  assert.deepEqual(executed, record.executed);
  if (parseError) {
    assert.equal(record.error, parseError);
    assert(!record.result);
    return { error: parseError, executed, passed: false };
  }
  assert.deepEqual(result.actions, record.result.actions);
  assert.equal(result.id, record.result.id);
  assert.equal(result.passed, record.result.passed);
  return { executed, passed: result.passed, id: result.id };
}
if (require.main === module) {
  const [mode, file, pin, dir] = process.argv.slice(2);
  if (mode === "replay") {
    const rows = require("node:fs").readFileSync(file, "utf8").split(/\r?\n/).filter(l => l.startsWith("ACTION_CAPTURE "));
    assert.equal(rows.length, 1);
    replayAction(JSON.parse(rows[0].slice(15)), pin, dir).then(console.log);
  } else capture(mode);
}
module.exports = { decode, dispatch, replayAction };
