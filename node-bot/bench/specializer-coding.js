"use strict";

// Review-only plan. No launch, trust provisioning, holdout reservation or activation.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { plan } = require("./specializer-trials");
const { digest } = require("./specializer-launch");
function schedule() {
  return plan("coding").map(({ family, split, arm, body }, index) => {
    const text = JSON.parse(body).messages[0].content;
    const prompt = "<|im_start|>user\n" + text + "<|im_end|>\n<|im_start|>assistant\n";
    const args = ["generate", "--model", "model.gguf", "--prompt", prompt, "--device", "cpu",
      "--threads", "1", "--ctx", "512", "--max-tokens", "64", "--temp", "0", "--seed", "42", "--no-prefix-cache", "--json"];
    return { index, family, split, arm, args, deadlineMs: 60000, attempts: 1 };
  });
}
function normalize(index, result, expectedBytes) {
  const task = schedule()[index];
  assert(task && Number.isSafeInteger(index));
  assert.deepEqual(result.args, task.args);
  assert(result.code === 0 && result.stderr === "" && result.ms > 0 && result.ms < task.deadlineMs);
  const bytes = Buffer.from(result.stdout, "base64");
  assert(bytes.length <= 32768 && bytes.toString("base64") === result.stdout);
  const r = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  assert(r.device === "Aether CPU Reference Backend" && r.vram_allocated_bytes === 0 && r.moe_h2d_transfers === 0);
  assert(Number.isSafeInteger(expectedBytes) && expectedBytes > 0 && r.mapped_model_bytes === expectedBytes);
  for (const ids of [r.prompt_tokens, r.generated_tokens]) {
    assert(Array.isArray(ids) && ids.length && ids.every(id => Number.isSafeInteger(id) && id >= 0));
  }
  assert(r.prompt_tokens.length <= 448 && r.generated_tokens.length <= 64);
  assert(typeof r.generated_text === "string");
  // CLI has no stop_reason field. A cap hit can never be a successful edit.
  return JSON.stringify({ model: "model.gguf", choices: [{ finish_reason: r.generated_tokens.length === 64 ? "length" : "stop",
    message: { content: r.generated_text } }] });
}
async function score(index, result, expectedBytes) {
  const raw = normalize(index, result, expectedBytes);
  const input = { mode: "coding", index, nonce: crypto.randomBytes(24).toString("hex"), raw };
  const row = await require("./specializer-judge").judge(input);
  require("./specializer-supervisor").checkOutcome(input, row);
  return row;
}
if (require.main === module) {
  const tasks = schedule();
  console.log(JSON.stringify({ scope: "review-only", sha256: digest(JSON.stringify(tasks)), tasks }, null, 2));
}
module.exports = { schedule, normalize, score };
