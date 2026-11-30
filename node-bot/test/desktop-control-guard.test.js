const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  normalizeAppName,
  normalizeCombo,
  checkProtectedWindow,
  checkProtectedElement,
  checkKeyCombo,
} = require("../desktop-control-guard");

describe("desktop-control-guard", () => {
  it("normalizes Windows and POSIX app paths to lowercase executables", () => {
    assert.equal(normalizeAppName("C:\\Windows\\System32\\Consent.exe"), "consent.exe");
    assert.equal(normalizeAppName("  Notepad.EXE "), "notepad.exe");
    assert.equal(normalizeAppName("/usr/bin/Firefox"), "firefox");
    assert.equal(normalizeAppName(""), "");
  });

  it("blocks UAC, elevated, secure desktop, protected processes, and password focus", () => {
    assert.equal(checkProtectedWindow({ isSecureDesktop: true }).blocked, true);
    assert.equal(checkProtectedWindow({ isElevated: true }).blocked, true);
    assert.equal(checkProtectedWindow({ app: "consent.exe" }).blocked, true);
    assert.equal(checkProtectedWindow({ app: "CredentialUIBroker.exe" }).blocked, true);
    assert.equal(checkProtectedWindow({ title: "User Account Control" }).blocked, true);
    assert.equal(checkProtectedWindow({ app: "1Password.exe", title: "1Password" }).blocked, true);
    assert.equal(checkProtectedWindow({ app: "msedge.exe", title: "Bank - InPrivate" }).blocked, true);
    assert.equal(checkProtectedWindow({ app: "notepad.exe", hasPasswordFocus: true }).blocked, true);
  });

  it("allows normal unlocked application windows", () => {
    assert.deepEqual(
      checkProtectedWindow({ app: "notepad.exe", title: "notes.txt - Notepad" }),
      { blocked: false, reason: null },
    );
  });

  it("blocks password fields and credential/secret UI elements", () => {
    assert.equal(checkProtectedElement({ role: "Edit", isPassword: true }).blocked, true);
    assert.equal(checkProtectedElement({ role: "PasswordBox", name: "Input" }).blocked, true);
    assert.equal(checkProtectedElement({ role: "Edit", name: "Enter OTP code" }).blocked, true);
    assert.equal(checkProtectedElement({ role: "Edit", automationId: "card_cvv" }).blocked, true);
    assert.deepEqual(
      checkProtectedElement({ role: "Button", name: "Save document", automationId: "btnSave" }),
      { blocked: false, reason: null },
    );
  });

  it("normalizes and blocks OS lock/SAS key combinations while allowing normal shortcuts", () => {
    assert.equal(normalizeCombo(" Control + Alt + Del "), "ctrl+alt+del");
    assert.equal(checkKeyCombo("Ctrl+Alt+Delete").blocked, true);
    assert.equal(checkKeyCombo("Control+Alt+Del").blocked, true);
    assert.equal(checkKeyCombo("Win+L").blocked, true);
    // Order, extra modifiers and every Windows-key alias the driver accepts.
    for (const combo of ["L+Win", "Ctrl+Win+L", "Shift+Windows+L", "LWin+L", "Cmd+L", "Alt+Ctrl+Del", "Del+Ctrl+Alt+Shift"]) {
      assert.equal(checkKeyCombo(combo).blocked, true, combo);
    }
    assert.deepEqual(checkKeyCombo("Win+R"), { blocked: false, reason: null });
    assert.equal(checkKeyCombo("").blocked, true);
    assert.deepEqual(checkKeyCombo("Ctrl+S"), { blocked: false, reason: null });
  });
});
