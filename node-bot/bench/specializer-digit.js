"use strict";
const assert = require("node:assert/strict");
const model = Object.freeze({
  repo: "Qwen/Qwen2.5-0.5B-Instruct-GGUF",
  revision: "9217f5db79a29953eb74d5343926648285ec7e67",
  file: "qwen2.5-0.5b-instruct-q4_k_m.gguf",
  blob: "a0ee18ee2bcb22c2b6c95360b292c2c40a2d7a03",
  sha256: "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db",
  bytes: 491400032,
});
function diagnostic() {
  return ["generate", "--model", "model.gguf", "--prompt",
    "<|im_start|>user\n7<|im_end|>\n<|im_start|>assistant\n", "--device", "cpu", "--threads", "1",
    "--ctx", "512", "--max-tokens", "64", "--temp", "0", "--seed", "42", "--no-prefix-cache", "--json"];
}
function checkTokens(result, probe = false) {
  const bytes = Buffer.from(result.stdout, "base64");
  assert.equal(bytes.toString("base64"), result.stdout);
  assert(bytes.length <= 32768);
  const reply = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  const { prompt_tokens: input, generated_tokens: output } = reply;
  assert(Array.isArray(input) && Array.isArray(output));
  assert([...input, ...output].every(n => Number.isSafeInteger(n) && n >= 0));
  const prefix = [151644, 882, 198], suffix = [151645, 198, 151644, 77091, 198];
  if (probe) {
    assert.deepEqual(result.args, diagnostic());
    assert.deepEqual(input, [...prefix, 22, ...suffix], "TOKENIZER_MISMATCH");
  } else {
    assert.deepEqual(input.slice(0, 3), prefix);
    assert.deepEqual(input.slice(-5), suffix);
  }
  assert(output.length > 0 && output.length < 64 && output.at(-1) === 151645 &&
    !output.slice(0, -1).some(n => n >= 151643), "MISSING_EOS_OR_TRUNCATED");
  assert(reply.device === "Aether CPU Reference Backend" && reply.vram_allocated_bytes === 0 &&
    reply.moe_h2d_transfers === 0 && reply.mapped_model_bytes === model.bytes);
  assert(result.code === 0 && result.stderr === "" && Number.isFinite(result.ms) && result.ms > 0 && result.ms < 60000);
  assert(typeof reply.generated_text === "string" && reply.generated_text.trim());
}
module.exports = { model, diagnostic, checkTokens };
