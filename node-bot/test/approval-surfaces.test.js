const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = file => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");

// Native STA tests exercise confirm, cancel and loading with an injected response.
test("Windows production confirmation defaults to No", () => {
  const panel = source("windows-native-launcher/SettingsPanel.cs");
  assert.match(panel, /confirmApprovalOff \?\? ConfirmApprovalOff/);
  assert.match(panel, /MessageBoxDefaultButton.Button2\) == DialogResult.Yes/);
});

test("every bridge prompt including Discord voice uses an untrusted frame", () => {
  for (const plugin of ["discord-bot", "telegram-bridge", "matrix-bridge"]) {
    const calls = source(`plugins/${plugin}/index.js`).split("deps.buildAssistantReply(").slice(1);
    assert.equal(calls.length, plugin === "discord-bot" ? 2 : 1);
    for (const call of calls) assert.ok(call.startsWith(`wrapUntrusted("${plugin.split("-")[0]}", text),`));
  }
});
