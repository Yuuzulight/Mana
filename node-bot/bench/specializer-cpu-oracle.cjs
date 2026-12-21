"use strict";
// Independent CPU oracle. Only data from the runtime enters this fresh sandbox.
const fs = require("node:fs");
const bytes = fs.readFileSync("observed.json");
const { nonce, rows } = JSON.parse(bytes);
const passed = rows.length === 2 && rows.every(({ stdout, code, stderr }, i) => {
  const r = JSON.parse(Buffer.from(stdout, "base64"));
  const last = [6, 9][i];
  return code === 0 && stderr === "" && r.device === "Aether CPU Reference Backend" &&
    r.mapped_model_bytes === 34976 && r.vram_allocated_bytes === 0 &&
    JSON.stringify(r.prompt_tokens) === JSON.stringify([4, 5, last]) &&
    JSON.stringify(r.generated_tokens) === JSON.stringify([last, last]) &&
    r.generated_text === ["cc", "ff"][i];
});
const digest = require("node:crypto").createHash("sha256").update(bytes).digest("hex");
console.log(JSON.stringify({ nonce, digest, passed }));
process.exitCode = passed ? 0 : 1;
