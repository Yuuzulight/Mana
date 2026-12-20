const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const source = file => fs.readFileSync(path.join(__dirname, "../..", file), "utf8");

test("Windows approval rows require opt-in and restore the previous choice before saving", () => {
  const panel = source("windows-native-launcher/SettingsPanel.cs");
  assert.match(panel, /confirm: picked => picked != Array.IndexOf\(ToolApprovalModes, "off"\) \|\|\s+ConfirmApprovalOff/);
  assert.match(panel, /confirm: picked => tier != "danger" \|\| picked != Array.IndexOf\(GitApprovalModes, "off"\) \|\|\s+ConfirmApprovalOff/);
  assert.match(panel, /MessageBoxDefaultButton.Button2\) == DialogResult.Yes/);
  const row = panel.slice(panel.indexOf("private SettingsRow LocalizedChoiceRow"));
  assert.match(row.split("save(box.SelectedIndex)")[0], /!confirm\(box.SelectedIndex\)[^]*loadingRows = true;[^]*box.SelectedIndex = before;[^]*return;/);
});

test("every bridge prompt including Discord voice uses an untrusted frame", () => {
  for (const plugin of ["discord-bot", "telegram-bridge", "matrix-bridge"]) {
    const calls = source(`plugins/${plugin}/index.js`).split("deps.buildAssistantReply(").slice(1);
    assert.equal(calls.length, plugin === "discord-bot" ? 2 : 1);
    for (const call of calls) assert.ok(call.startsWith(`wrapUntrusted("${plugin.split("-")[0]}", text),`));
  }
});
