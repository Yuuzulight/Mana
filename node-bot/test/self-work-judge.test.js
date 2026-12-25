const test = require("node:test");
const assert = require("node:assert/strict");
const { createGoalReview, parseVerdict } = require("../ai/llama/goal-review");
const { buildSamplingParams } = require("../ai/sampler-presets");

const good = '{"complete":true,"missing":[]}';
const choice = (content, finish_reason = "stop") => ({ message: { content }, finish_reason });

test("judge accepts only one complete verdict with bounded, consistent evidence", () => {
  const wrapped = "<think>example {}</think>\n```json\n" + good + "\n```";
  assert.deepEqual(parseVerdict(choice(wrapped)), JSON.parse(good));
  assert.deepEqual(parseVerdict(choice('{"missing":[" test "],"complete":false}')),
    { complete: false, missing: ["test"] });
  for (const content of [
    good.slice(0, -1), good + good, "maybe " + good, "<think>" + good,
    '{"complete":true}', '{"complete":false,"complete":true,"missing":[]}',
    '{"complete":true,"missing":[],"extra":1}', '{"complete":"true","missing":[]}',
    '{"complete":false,"missing":[]}', '{"complete":true,"missing":["gap"]}',
    '{"complete":false,"missing":[null]}', '{"complete":false,"missing":[" "]}',
    JSON.stringify({ complete: false, missing: ["x".repeat(161)] }),
    JSON.stringify({ complete: false, missing: Array(5).fill("gap") }),
  ]) assert.equal(parseVerdict(choice(content)), null, content);
  assert.equal(parseVerdict(choice(good, "length")), null);
});

test("judge raises a 512 token request, caps it to context and rejects invalid server output", async () => {
  const requests = [];
  const { reviewGoalCompletion } = createGoalReview({
    ensureServer() {}, state: { port: 1 }, buildSamplingParams, env: {},
    fetchImpl(url, options) {
      requests.push(JSON.parse(options.body));
      return { ok: true, json: () => ({ json_valid: requests.length === 1, choices: [choice(good)] }) };
    },
  });
  const review = contextSize => reviewGoalCompletion({
    prompt: "do this", goal: "this", toolCalls: [], toolNames: [], draft: "done", maxTokens: 512, contextSize,
  });
  assert.deepEqual(await review(12288), JSON.parse(good));
  assert.equal(requests[0].max_tokens, 1024);
  assert.equal(requests[0].response_format.json_schema.schema.additionalProperties, false);
  assert.equal(await review(1300), null);
  assert.ok(requests[1].max_tokens >= 512 && requests[1].max_tokens < 800);
  assert.equal(await review(600), null);
  assert.equal(requests.length, 2);
});

test("nine edits in 8192 tokens reach the real local judge once", async () => {
  const { createLlamaServerRuntime } = require("../ai/llama-server-runtime");
  const plan = "self_work__plan", read = "self_work__read", edit = "coding__propose_edit";
  const tests = "coding__run_tests", finish = "session_goal__finish";
  const paths = Array.from({ length: 9 }, (_, i) => "src/file-" + i + ".js");
  const turns = [[plan, {}]];
  for (const path of paths) for (const name of [read, edit, tests]) turns.push([name, { path }]);
  turns.push([finish, {}]);
  const posts = [], verdicts = [];
  let index = 0;
  const runtime = createLlamaServerRuntime({
    env: { LLAMA_MODEL: __filename, LLAMA_SERVER_BIN: process.execPath, LLAMA_CONTEXT: "8192", LLAMA_SERVER_VRAM_GUARD: "0" },
    registerExitHandlers: false,
    spawn() { throw Error("offline only"); },
    async fetch(url, init) {
      if (url.endsWith("/health")) return Response.json({ status: "ok" });
      if (url.endsWith("/props")) return Response.json({ model_path: __filename, default_generation_settings: { n_ctx: 8192 } });
      const body = JSON.parse(init.body);
      if (body.response_format?.json_schema?.name === "goal_review") {
        assert.equal(init.method, "POST");
        posts.push(body);
        return Response.json({ choices: [choice(good)] });
      }
      if (body.tool_choice === "none") return Response.json({ choices: [choice("finished")] });
      const [name, args] = turns[index++];
      const call = { id: String(index), type: "function", function: { name, arguments: JSON.stringify(args) } };
      return Response.json({ choices: [{ message: { tool_calls: [call] } }] });
    },
  });
  const result = await runtime.runToolAwareReply("Update modules", {
    tools: [plan, read, edit, tests, finish].map(name => ({ type: "function", function: { name, parameters: {} } })),
    onGoalReview: verdict => verdicts.push(verdict),
    executeTool(name, { path }) {
      if (name === plan) return "Active plan: update nine modules and verify each";
      if (name === finish) return "finished";
      if (name === read) return "obsolete source".padEnd(900, "r");
      if (name === edit) return JSON.stringify({ status: "ok", diff: "d".repeat(900) });
      const passed = path === paths.at(-1);
      return JSON.stringify({ passed, output: passed ? "x".repeat(890) + "final-pass" : "stale-fail".padEnd(900, "x") });
    },
  }, { selfWork: true, goal: "Update modules", maxRounds: 32, maxTokens: 512 });
  assert.equal(index, 29, result.content);
  assert.equal(posts.length, 1, result.content);
  assert.deepEqual(verdicts, [JSON.parse(good)]);
  assert.equal(result.content, "finished");
  const evidence = posts[0].messages.at(-1).content;
  assert.match(evidence, /Active plan: update nine modules/);
  for (const path of paths) assert.ok(evidence.includes('coding__propose_edit({"path":"' + path + '"})'));
  assert.match(evidence, /Latest test run, after the last edit: passed[\s\S]*final-pass/);
  assert.doesNotMatch(evidence, /obsolete source|stale-fail/);
});
