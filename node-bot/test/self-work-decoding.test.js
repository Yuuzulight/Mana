const test = require("node:test");
const assert = require("node:assert/strict");
const { createToolReply } = require("../ai/llama/tool-reply");
const { createCompletions } = require("../ai/llama/completions");
const { checkToolCallArgs } = require("../ai/llama-server-runtime");

const supported = { json_schema: true, tool_choice: true };
const phases = ["inspect", "edit", "verify", "repair"];
async function run({ policy, script, prompt, caps, mode, review = { complete: true }, selfWork = true, remote, reject, pending, invalid, scoped, requests = [], executed = [], batch, size = 800, timings, usage = 7000 } = {}) {
  const tools = phases.map(name => ({
    type: "function",
    function: { name, parameters: {
      type: "object", properties: { path: { type: "string" } }, required: ["path"],
    } },
  }));
  let turn = 0;
  const context = {
    env: { MANA_SELF_WORK_CONSTRAINED: mode }, state: { port: 1 },
    chatUrl: remote ? () => "https://example.invalid" : undefined,
    WeakSet, KEEP_RECENT_TOOL_RESULTS: 1, nowMs: () => 0,
    ensureServer() {}, buildSamplingParams: () => ({ params: {} }),
    logPromptCache() {}, logPerf() {}, scheduleIdleShutdown() {},
    stripThinking: text => text || "", checkToolCallArgs,
    reviewGoalCompletion: () => review,
    async fetchImpl(url, options) {
      if (url.endsWith("/props")) return { ok: true, json: () => ({
        capabilities: caps, default_generation_settings: { n_ctx: script ? 32000 : 10000 },
      }) };
      const body = JSON.parse(options.body);
      requests.push(body);
      if (reject && requests.length === 1) return { ok: false, status: 400, text: async () => reject };
      const message = body.tools ? { tool_calls: [{
        id: String(turn), type: "function", function: {
          name: script ? script[turn][0] : phases[turn++], arguments: script ? JSON.stringify(script[turn++][1]) : invalid ? "{}" : JSON.stringify({ path: "x.js" }),
        },
      }] } : { content: "summary" };
      if (batch && body.tools) message.tool_calls.push({
        id: "later", type: "function", function: { name: "edit", arguments: '{"path":"x.js"}' },
      });
      return { ok: true, json: () => ({ choices: [{ message }], timings, usage: { prompt_tokens: usage } }) };
    },
  };
  const { getContextSize, buildMessages } = createCompletions(context);
  const reply = await createToolReply({ ...context, getContextSize, buildMessages }).runToolAwareReply(
    prompt || "Repo index: x.js\nIssue #1", policy || {
      get tools() { return scoped ? tools.slice(executed.length, executed.length + 1) : tools; },
      goalTools: tools,
      executeTool(name) {
        executed.push(name);
        return JSON.stringify({ status: pending ? "pending" : "ok", phase: name, diff: "x".repeat(size) });
      },
    }, {
      selfWork, goal: "fix", maxRounds: script?.length || 4, overrideSystemPrompt: "rules",
      onRound: round => "round " + round,
    });
  return { requests, executed, reply };
}

test("local work appends inspect/edit/verify/repair even above the ordinary trim threshold", async () => {
  const { requests, executed } = await run({ caps: supported });
  assert.deepEqual(executed, phases);
  assert.equal(requests.length, 5);
  for (const [i, body] of requests.entries()) {
    if (i) {
      const previous = requests[i - 1].messages;
      assert.equal(JSON.stringify(body.messages.slice(0, previous.length)), JSON.stringify(previous));
      assert.equal(JSON.parse(body.messages[previous.length + 1].content).phase, phases[i - 1]);
    }
    if (i === 4) {
      assert.equal(body.tool_choice, "none");
      assert.ok(!body.tools && !body.response_format);
      continue;
    }
    assert.equal(body.messages.at(-1).content, "round " + (i + 1));
    assert.equal(JSON.stringify(body.tools), JSON.stringify(requests[0].tools));
    assert.equal(body.tool_choice, "required");
    assert.equal(body.response_format.type, "json_schema");
    const variants = body.response_format.json_schema.schema.oneOf;
    assert.deepEqual(variants.map(v => v.properties.name.const), phases);
    assert.deepEqual(variants[i].properties.arguments, body.tools[i].function.parameters);
    assert.deepEqual(variants[i].required, ["name", "arguments"]);
  }
});

test("missing or partial advertisement, opt-out, remote and ordinary turns keep auto", async () => {
  for (const options of [{}, { caps: { json_schema: true } }, { caps: supported, mode: "0" },
    { remote: true, mode: "1" }, { selfWork: false, mode: "1" }]) {
    const { requests } = await run(options);
    assert.ok(requests.slice(0, -1).every(b => b.tool_choice === "auto" && !b.response_format));
  }
});

test("explicit opt-in retries a rejected format once without duplicating work", async () => {
  const { requests, executed } = await run({ mode: "1", reject: "unsupported response_format" });
  assert.equal(requests[0].tool_choice, "required");
  assert.deepEqual(requests[0].messages, requests[1].messages);
  assert.ok(requests.slice(1, -1).every(b => b.tool_choice === "auto" && !b.response_format));
  assert.deepEqual(executed, phases);
  await assert.rejects(run({ mode: "1", reject: "bad input" }), /bad input/);
});

test("constrained requests still stop for approval and refuse missing arguments", async () => {
  const pending = await run({ mode: "1", pending: true });
  assert.deepEqual(pending.executed, ["inspect"]);
  assert.equal(pending.requests[1].tool_choice, "none");
  const invalid = await run({ mode: "1", invalid: true });
  assert.deepEqual(invalid.executed, []);
  assert.equal(invalid.reply.toolCalls.length, 3);
});

test("scoped agent constraints follow the current policy, never the full goal inventory", async () => {
  const { requests } = await run({ mode: "1", scoped: true });
  for (const [i, name] of phases.entries()) {
    const { tools, response_format } = requests[i];
    assert.deepEqual(tools.map(t => t.function.name), [name]);
    assert.deepEqual(response_format.json_schema.schema.oneOf.map(v => v.properties.name.const), [name]);
  }
});

test("a mention of tool_choice in an unrelated 400 preserves the error and never retries", async () => {
  const requests = [];
  const reject = "invalid messages[0].content with tool_choice=required";
  await assert.rejects(run({ mode: "1", requests, reject }), {
    message: "llama-server reply failed (400): " + reject,
  });
  assert.equal(requests.length, 1);
});

test("pending inspect stops a batched edit and pairs every tool ID for the summary", async () => {
  const { requests, executed, reply } = await run({ batch: true, pending: true });
  assert.deepEqual(executed, ["inspect"]);
  assert.equal(reply.toolCalls.length, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].tool_choice, "none");
  assert.deepEqual(requests[1].messages.filter(m => m.role === "tool").map(m => m.tool_call_id), ["0", "later"]);
  assert.match(requests[1].messages.at(-1).content, /Skipped/);
});

test("new tool output stops the next POST before the context guard, including forced summaries", async () => {
  for (const options of [{ size: 3600 }, { size: 3600, pending: true }, { size: 25000, usage: 0 }]) {
    const { requests, executed, reply } = await run(options);
    assert.equal(requests.length, 1);
    assert.deepEqual(executed, ["inspect"]);
    assert.match(reply.content, /outgrew the model/);
    assert.ok(reply.messages.some(m => m.role === "tool" && m.content.length >= options.size));
  }
});

test("explicit parameter rejections retry once and structured errors respect the named field", async () => {
  for (const reject of ["tool_choice is not supported", "invalid json_schema",
    JSON.stringify({ error: { param: "response_format", code: "unsupported_value" } })]) {
    const { requests } = await run({ mode: "1", reject, pending: true });
    assert.deepEqual(requests.map(r => r.tool_choice), ["required", "auto", "none"]);
  }
  const requests = [];
  const reject = JSON.stringify({ error: {
    param: "messages[0].content", message: "invalid tool_choice in quoted text",
  } });
  await assert.rejects(run({ mode: "1", requests, reject }), /messages/);
  assert.equal(requests.length, 1);
});

test("quoted constraint diagnostics in invalid message content never trigger a retry or execution", async () => {
  const requests = [];
  const executed = [];
  const reject = "messages[0].content contains invalid tool_choice in quoted text";
  await assert.rejects(run({ mode: "1", requests, executed, reject }), {
    message: "llama-server reply failed (400): " + reject,
  });
  assert.equal(requests.length, 1);
  assert.deepEqual(executed, []);
});

for (const reject of [undefined, "invalid json_schema"]) {
  test("local autonomous plan recovers from oversized discovery and bad edits " + (reject || "with schema"), async t => {
    const fs = require("node:fs");
    const path = require("node:path");
    const cache = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "plan-"));
    t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
    const root = path.join(cache, "repo");
    fs.mkdirSync(path.join(root, "node-bot"), { recursive: true });
    const file = "node-bot/math.js";
    fs.writeFileSync(path.join(root, file), "function caller() { return compute(); }\nfunction compute() { return leaf() - 1; }\nfunction leaf() { return 1; }\n" + ("//" + "x".repeat(900) + "\n").repeat(80));
    const verify = "node --test test/math.test.js";
    const plan = { files: [file + ": replace subtraction with addition in compute"], steps: ["Fix compute", "Run math tests"], verify };
    const edit = ["coding__propose_edit", { path: file, old_text: "leaf() - 1", new_text: "leaf() + 1" }];
    const script = [
      ["self_work__read", { path: file }],
      ["self_work__plan", reject ? { ...plan, verify: "echo bypass" } : { ...plan, steps: ["x".repeat(161), "verify"] }],
      edit,
      ["self_work__plan", plan],
      ["self_work__delete", { path: "node-bot/other.js" }],
      edit,
      ["coding__run_tests", { path: "node-bot/test/math.test.js" }],
    ];
    const requests = [], commands = [];
    const work = require("../self-work").createSelfWork({
      repoRoot: root, graphCache: reject ? path.join(root, file) : cache, ramPercent: () => 40, isGaming: () => false,
      runTests: async command => { commands.push(command); return { exitCode: 0, output: "ok" }; },
      runLoop: async (prompt, policy) => (await run({ prompt, policy, script, caps: supported, requests, reject })).reply,
    });
    const result = await work.bench({ number: 1, title: "Fix compute", body: file }, root);
    assert.ifError(result.error);
    const first = requests[0];
    if (reject) assert.doesNotMatch(JSON.stringify(first.messages), /Code graph hints/);
    else assert.match(JSON.stringify(first.messages), /compute node-bot\/math.js:2-\d+ \| callers: caller .*callees: leaf /);
    const schema = first.response_format.json_schema.schema.oneOf.find(item => item.properties.name.const === "self_work__plan");
    assert.equal(schema.properties.arguments.properties.files.maxItems, 5);
    if (reject) assert.equal(requests[1].tool_choice, "auto");
    for (const [i, body] of requests.entries()) {
      if (i) assert.deepEqual(body.messages.slice(0, requests[i - 1].messages.length), requests[i - 1].messages);
    }
    const outputs = requests.at(-1).messages.filter(m => m.role === "tool").map(m => m.content);
    assert.match(outputs[0], /truncated/);
    assert.ok(outputs.every(text => text.length <= 3200));
    assert.match(outputs[1], /Plan first/);
    assert.match(outputs[2], /before editing/);
    assert.match(outputs[4], /before editing/);
    assert.match(fs.readFileSync(path.join(root, file), "utf8"), /leaf\(\) \+ 1/);
    assert.deepEqual(commands, [verify]);
    assert.equal(result.run.lastTestPassed, true);
  });
}

test("passing unfinished attempt retains only planned review targets and bounds the append-only review transcript", async t => {
  const fs = require("node:fs");
  const path = require("node:path");
  const cache = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "review-plan-"));
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  const root = path.join(cache, "repo");
  fs.mkdirSync(path.join(root, "node-bot"), { recursive: true });
  const a = "node-bot/a.js", b = "node-bot/b.js";
  const original = "const value = 1;\n" + ("//" + "x".repeat(900) + "\n").repeat(80);
  fs.writeFileSync(path.join(root, a), "const value = 0;\n");
  fs.writeFileSync(path.join(root, b), original);
  const edit = (file, from, to) => ["coding__propose_edit", {
    path: file, old_text: "value = " + from, new_text: "value = " + to,
  }];
  const attempt = [
    ["self_work__read", { path: a }],
    ["self_work__plan", { files: [a + ": adjust value"], steps: ["Adjust value", "Test value"], verify: "node --test test/a.test.js" }],
    edit(a, 0, 1),
    ["coding__run_tests", { path: "node-bot/test/a.test.js" }],
  ];
  const review = [
    edit(b, 1, 2),
    ["self_work__delete", { path: b }],
    ["self_work__read", { path: b }],
    edit(a, 1, 2),
  ];
  const requests = [];
  let rounds = 0;
  const work = require("../self-work").createSelfWork({
    repoRoot: root, graphCache: cache, ramPercent: () => 40,
    isGaming: () => rounds === 2, // Stop before resetting for another attempt.
    exec: async () => ({ code: 0, stdout: "" }),
    runTests: async () => ({ exitCode: 0, output: "ok" }),
    async runLoop(prompt, policy) {
      const result = await run({ prompt, policy, caps: supported, script: rounds ? review : attempt, requests: rounds ? requests : [] });
      rounds++;
      return result.reply;
    },
  });
  const result = await work.bench({ number: 2, title: "Adjust value", body: a }, root, { attempts: 2 });
  assert.ifError(result.error);
  assert.equal(rounds, 2);
  assert.match(JSON.stringify(requests[0].messages), /Your change so far passes/);
  for (let i = 1; i < requests.length; i++) {
    const previous = requests[i - 1].messages;
    assert.deepEqual(requests[i].messages.slice(0, previous.length), previous);
  }
  const outputs = requests.at(-1).messages.filter(m => m.role === "tool").map(m => m.content);
  assert.match(outputs[0], /before editing/);
  assert.ok(outputs.every(text => text.length <= 3200));
  assert.match(outputs[1], /before editing/);
  assert.match(outputs[2], /truncated/);
  assert.equal(fs.readFileSync(path.join(root, b), "utf8"), original);
  assert.equal(fs.readFileSync(path.join(root, a), "utf8"), "const value = 2;\n");
});

test("an inconclusive local completion review cannot pass the finish gate", async () => {
  const { reply } = await run({ caps: supported, review: null });
  assert.match(reply.content, /^Not done yet: the completion review was inconclusive/);
});

test("three edits keep the active plan, paths and latest evidence within the prompt budget", async () => {
  const read = "self_work__read", edit = "coding__propose_edit", tests = "coding__run_tests";
  const plan = "self_work__plan", pass = "self_work__review";
  const script = [[plan, {}]];
  for (const path of ["label.js", "receipt.js", "summary.js"]) {
    script.push([read, { path }], [edit, { path }], [tests, { path }]);
  }
  script.push([pass, { pass: "correctness" }], [pass, { pass: "scope" }]);
  const policy = {
    tools: [plan, read, edit, tests, pass].map(name => ({
      type: "function", function: { name, parameters: { type: "object", properties: {
        path: { type: "string" }, pass: { type: "string" },
      } } },
    })),
    executeTool(name, args) {
      if (name === plan) return "active plan: format labels, receipts and summaries";
      if (name === read) return "old source ".repeat(400);
      if (name === pass) return args.pass + " diff " + "d".repeat(4000);
      const output = args.path + "z".repeat(4000);
      if (name === tests) return JSON.stringify({ passed: args.path === "summary.js", output }) + "\n[Round 11 of 30]";
      return JSON.stringify({ status: "ok", relativePath: args.path, diff: output });
    },
  };
  const { requests } = await run({ policy, script, caps: supported });
  const tokens = body => Math.ceil(JSON.stringify(body).length / 3);
  const checkpoints = [4, 7, 10].map(i => tokens(requests[i]));
  assert.ok(Math.max(...checkpoints) - Math.min(...checkpoints) < 600, checkpoints.join(","));
  const final = requests.at(-1).messages.filter(m => m.role === "tool").map(m => m.content);
  assert.equal(final.length, script.length);
  assert.match(final[0], /active plan/);
  assert.equal(final.filter(text => text.includes("old source")).length, 0);
  assert.deepEqual([2, 5].map(i => JSON.parse(final[i]).modified), ["label.js", "receipt.js"]);
  assert.match(JSON.parse(final[8]).diff, /^summary.js/);
  assert.equal(JSON.parse(final[9].split("\n")[0]).passed, true);
  assert.equal(JSON.parse(final[6]).superseded, true);
  assert.equal(JSON.parse(final[10]).reviewed, "correctness");
  assert.match(final[11], /^scope diff/);
});

test("Aether usage includes cached tokens, timing-only servers still enforce the full limit", async () => {
  const timings = { prompt_n: 5039, cache_n: 4713 };
  const live = await run({ caps: supported, usage: 5039, timings });
  assert.deepEqual(live.executed, phases);
  const fallback = await run({ caps: supported, usage: 0, timings });
  assert.equal(fallback.requests.length, 1);
  assert.match(fallback.reply.content, /outgrew/);
});
