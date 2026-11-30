"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { checkToolCallArgs } = require("../ai/llama-server-runtime");
const { buildNegativeRejectionSamples } = require("../../tools/lora-training/generate_negative_rejection_samples");

test("#35 Negative Rejection: rejects invalid JSON, non-object args, missing required params, wrong types, empty strings, enum violations, and extra keys", () => {
  const schema = {
    type: "object",
    additionalProperties: false,
    properties: {
      path: { type: "string" },
      count: { type: "integer" },
      mode: { type: "string", enum: ["fast", "strict"] },
    },
    required: ["path"],
  };

  assert.match(checkToolCallArgs("{bad json", schema).problem, /valid JSON/);
  assert.match(checkToolCallArgs("[1,2]", schema).problem, /JSON object/);

  const missing = checkToolCallArgs({ count: 3 }, schema);
  assert.deepEqual(missing.missing, ["path"]);

  const wrongType = checkToolCallArgs({ path: "a.js", count: "three" }, schema);
  assert.match(wrongType.problem, /count: expected integer/);

  const emptyReq = checkToolCallArgs({ path: "   " }, schema);
  assert.match(emptyReq.problem, /cannot be empty/);

  const badEnum = checkToolCallArgs({ path: "a.js", mode: "turbo" }, schema);
  assert.match(badEnum.problem, /must be one of/);

  const extraKey = checkToolCallArgs({ path: "a.js", unknownFlag: true }, schema);
  assert.match(extraKey.problem, /unexpected parameter/);

  const valid = checkToolCallArgs({ path: "a.js", count: 5, mode: "strict" }, schema);
  assert.equal(valid.problem, undefined);
  assert.deepEqual(valid.missing, []);
});

test("#35 Negative Rejection dataset generator yields valid contrastive examples", () => {
  const samples = buildNegativeRejectionSamples();
  assert.ok(samples.length >= 4);
  for (const s of samples) {
    assert.ok(s.id && s.badCall?.name && s.expectedBehavior);
  }
});
