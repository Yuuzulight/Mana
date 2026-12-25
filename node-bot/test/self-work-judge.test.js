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
