"use strict";

// Copied only after the agent loop closes. The sandbox receives a frozen
// integer export and a random challenge. No model-provided program is loaded.
const fs = require("node:fs");
const crypto = require("node:crypto");
const source = fs.readFileSync("value.js", "utf8");
const challenge = fs.readFileSync("challenge", "utf8");
const value = /^module\.exports = (0|[1-9]\d{0,5});\n?$/.exec(source)?.[1];
const digest = crypto.createHash("sha256").update(source).digest("hex");
const ok = Number(value) === 24 + 12;
console.log(JSON.stringify({ challenge, digest, ok }));
process.exitCode = ok ? 0 : 1;
