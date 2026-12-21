"use strict";

// This file enters only the post-edit sandbox. No oracle data is sent to inference.
const fs = require("node:fs");
const { isDeepStrictEqual } = require("node:util");
const { family, nonce } = JSON.parse(fs.readFileSync("trial.json", "utf8"));
const vectors = {
  negation: [[false, true], [true, false]],
  prefix: [["", ""], ["frost", "f"], ["Z", "Z"]],
  bucket: [[0, 0], [-7, -6], [12, 12], [13, 18], [5, 6]],
  delimiter: [["a/b/c", "b/c"], ["abc", "abc"], ["/", ""], ["//z", "/z"]],
  deduplication: [[[3, 1, 3, 2], [3, 1, 2]], [[], []], [["b", "a", "b"], ["b", "a"]]],
  interval: [[-3, true], [-2, false], [0, false], [8.9, false], [9, true]],
};
const fn = require("./value.js");
const passed = vectors[family].every(([input, expected]) => {
  const original = structuredClone(input);
  return isDeepStrictEqual(fn(input), expected) && isDeepStrictEqual(original, input);
});
const digest = require("node:crypto").createHash("sha256").update(fs.readFileSync("value.js")).digest("hex");
console.log(JSON.stringify({ nonce, digest, passed }));
process.exitCode = passed ? 0 : 1;
