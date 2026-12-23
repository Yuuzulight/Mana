const test = require("node:test");
const assert = require("node:assert/strict");
const { createToolReply } = require("../ai/llama/tool-reply");
const { createCompletions } = require("../ai/llama/completions");
const { checkToolCallArgs } = require("../ai/llama-server-runtime");

const supported = { json_schema: true, tool_choice: true };
const phases = ["inspect", "edit", "verify", "repair"];
async function run({ caps, mode, selfWork = true, remote, reject, pending, invalid, scoped } = {}) {
  const requests = [];
  const executed = [];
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
    reviewGoalCompletion: () => ({ complete: true }),
    async fetchImpl(url, options) {
      if (url.endsWith("/props")) return { ok: true, json: () => ({
        capabilities: caps, default_generation_settings: { n_ctx: 10000 },
      }) };
      const body = JSON.parse(options.body);
      requests.push(body);
      if (reject && requests.length === 1) return { ok: false, status: 400, text: async () => reject };
      const message = body.tools ? { tool_calls: [{
        id: String(turn), type: "function", function: {
          name: phases[turn++], arguments: invalid ? "{}" : JSON.stringify({ path: "x.js" }),
        },
      }] } : { content: "summary" };
      return { ok: true, json: () => ({ choices: [{ message }], usage: { prompt_tokens: 7000 } }) };
    },
  };
  const { getContextSize, buildMessages } = createCompletions(context);
  const reply = await createToolReply({ ...context, getContextSize, buildMessages }).runToolAwareReply(
    "Repo index: x.js\nIssue #1", {
      get tools() { return scoped ? tools.slice(executed.length, executed.length + 1) : tools; },
      goalTools: tools,
      executeTool(name) {
        executed.push(name);
        return JSON.stringify({ status: pending ? "pending" : "ok", phase: name, diff: "x".repeat(800) });
      },
    }, {
      selfWork, goal: "fix", maxRounds: 4, overrideSystemPrompt: "rules",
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
