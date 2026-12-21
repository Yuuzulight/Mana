"use strict";

// The local user's key is outside the experiment bundle. An imported JSON file
// cannot establish its own trust root. Same-user code execution is trusted.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const dir = path.join(os.homedir(), ".mana", "specializer");
const file = path.join(dir, "receipt.key");
function mac(domain, value, create = false) {
  if (create && !fs.existsSync(file)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, crypto.randomBytes(32), { flag: "wx", mode: 0o600 });
  }
  const key = fs.readFileSync(file);
  if (key.length !== 32) throw new Error("RECEIPT_KEY");
  return crypto.createHmac("sha256", key).update(JSON.stringify([domain, value])).digest("hex");
}
module.exports = { mac };
