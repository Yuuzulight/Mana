"use strict";

// Called only under the supervisor's deny-write/delete source handle. Supply
// one approved GGUF, never a directory, link, arbitrary repository or glob.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { pipeline } = require("node:stream/promises");

async function stageModel(source, root, expected) {
  const { protectedPath } = require("./specializer-launch");
  protectedPath(root);
  protectedPath(source);
  const st = fs.lstatSync(source);
  assert(path.extname(source).toLowerCase() === ".gguf" && st.isFile() && st.nlink === 1);
  assert(/^[a-f0-9]{64}$/.test(expected.sha256) && expected.bytes === st.size &&
    st.size >= 24 && st.size <= 512 * 1024 * 1024, "MODEL_SCOPE");
  const target = path.join(root, "model.gguf");
  const output = await fs.promises.open(target, "wx", 0o600);
  const hash = crypto.createHash("sha256");
  try {
    const input = fs.createReadStream(source, { end: st.size - 1, highWaterMark: 256 * 1024 });
    let count = 0;
    await pipeline(input, async function* (chunks) {
      for await (const chunk of chunks) {
        if (!count) assert.equal(chunk.subarray(0, 4).toString(), "GGUF");
        count += chunk.length;
        hash.update(chunk);
        yield chunk;
      }
    }, output.createWriteStream());
    assert(count === st.size && hash.digest("hex") === expected.sha256, "MODEL_IDENTITY");
    return target;
  } catch (error) {
    await output.close();
    fs.unlinkSync(target);
    throw error;
  }
}
module.exports = { stageModel };
