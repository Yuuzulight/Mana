const { spawn } = require("node:child_process");
const path = require("node:path");

async function ownedWindow() {
  const proc = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-File",
    path.join(__dirname, "owned-button.ps1")], { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  return require("../../tools/owned-window").bindOwnedWindow(proc);
}
module.exports = { ownedWindow };
