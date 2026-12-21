"use strict";

// A small, untrained Qwen3 network for CPU dispatch and token-path checks.
// Shapes follow Aether tests/test_gguf_execution.cpp. F32 rows are aligned.
// The residual stream preserves the last token's dominant coordinate.
function tiny() {
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const f32 = n => { const b = Buffer.alloc(4); b.writeFloatLE(n); return b; };
  const str = s => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
  const kv = [];
  const entry = (key, type, data) => kv.push(Buffer.concat([str(key), u32(type), data]));
  entry("general.architecture", 8, str("qwen3"));
  for (const [key, n] of Object.entries({ block_count: 1, embedding_length: 32, feed_forward_length: 32,
    "attention.head_count": 2, "attention.head_count_kv": 2, "attention.key_length": 16, context_length: 64 })) {
    entry("qwen3." + key, 4, u32(n));
  }
  entry("qwen3.attention.layer_norm_rms_epsilon", 6, f32(1e-6));
  entry("qwen3.rope.freq_base", 6, f32(10000));
  entry("tokenizer.ggml.eos_token_id", 4, u32(3));
  const tokens = ["<unk>", "<|im_start|>", "<|im_end|>", "<|endoftext|>", ..."abcdefghijkl"];
  const array = (key, type, values) => entry("tokenizer.ggml." + key, 9, Buffer.concat([u32(type), u64(values.length), ...values]));
  array("tokens", 8, tokens.map(str));
  array("token_type", 5, tokens.map((_, i) => u32(i > 0 && i < 4 ? 3 : 1)));
  array("merges", 8, [str("a b")]);
  const headers = [], tensors = [];
  let offset = 0;
  function tensor(name, dims, value) {
    const bytes = Buffer.alloc(dims.reduce((a, b) => a * b) * 4);
    for (let i = 0; i < bytes.length / 4; i++) bytes.writeFloatLE(value(i % 32, Math.floor(i / 32)), 4 * i);
    headers.push(str(name + ".weight"), u32(dims.length), ...dims.map(u64), u32(0), u64(offset));
    offset += bytes.length;
    tensors.push(bytes);
  }
  for (const name of ["token_embd", "output"]) tensor(name, [32, 16], (x, y) => Number(x === y));
  for (const name of ["output_norm", "blk.0.attn_norm", "blk.0.ffn_norm", "blk.0.attn_q_norm", "blk.0.attn_k_norm"])
    tensor(name, [name.endsWith("_norm") && /_[qk]_norm$/.test(name) ? 16 : 32], () => 1);
  for (const name of ["attn_q", "attn_k", "attn_v", "attn_output", "ffn_gate", "ffn_up", "ffn_down"])
    tensor("blk.0." + name, [32, 32], (x, y) => x === y ? 0.02 : 0);
  const head = Buffer.concat([Buffer.from("GGUF"), u32(3), u64(tensors.length), u64(kv.length), ...kv, ...headers]);
  return Buffer.concat([head, Buffer.alloc((32 - head.length % 32) % 32), ...tensors]);
}

const backendPin = "2f03d09cb2adb4b30919443117718daf374288a4d8a4b9030a4eba921dcfc064";
const requests = ["4,5,6", "4,5,9"].map(ids => ["generate", "--model", "model.gguf", "--tokens", ids,
  "--device", "cpu", "--threads", "1", "--ctx", "32", "--max-tokens", "2", "--temp", "0", "--seed", "42", "--no-prefix-cache", "--json"]);
module.exports = { tiny, backendPin, requests };
