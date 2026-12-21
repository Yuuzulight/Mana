"use strict";
// Trusted, immutable checker. Treat the edit as data and never load the module.
const fs = require("node:fs");
const assert = require("node:assert/strict");
const { file, expected } = JSON.parse(fs.readFileSync("test/check.json", "utf8"));
assert(/^(capacity|offset|timeout|mask)\.js$/.test(file));
const text = fs.readFileSync(file, "utf8").trim();
const match = /^module\.exports = (0|[1-9]\d{0,5});$/.exec(text);
assert(match, "INVALID_EDIT");
const value = Number(match[1]);
console.log("observed=" + value);
process.exitCode = value === expected ? 0 : 1;
