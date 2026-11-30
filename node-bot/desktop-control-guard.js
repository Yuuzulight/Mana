// #1333: failsafe guards ensuring Mana never reads or acts on protected
// windows (UAC, credential prompts, elevated windows, password fields,
// screen privacy guard list) or executes dangerous OS key combinations.
const path = require("node:path");
const { isPrivateWindow } = require("./screen-intents");

const PROTECTED_PROCESSES = new Set([
  "consent.exe",
  "credentialuibroker.exe",
  "lockapp.exe",
  "logonui.exe",
  "winlogon.exe",
  "lsass.exe",
  "runas.exe",
  "smartscreen.exe",
  "securityhealthsystray.exe",
  "secedit.exe",
  "taskmgr.exe",
]);

const PROTECTED_TITLE_RE =
  /\b(?:user account control|windows security|enter your credentials|administrator approval|bitlocker|windows hello|sign in to windows|security warning)\b/i;

const SENSITIVE_FIELD_RE =
  /(?:^|[^a-z0-9])(?:password|passcode|pin|one[- _]?time|otp|2fa|totp|cvv|card[- _]?number|secret|recovery[- _]?key|seed[- _]?phrase|master[- _]?key|passphrase)(?=$|[^a-z0-9])/i;

// Every name the driver accepts for the Windows key. Kept in sync with
// WIN_KEY_NAMES in desktop-control-driver.js so the guard sees what it presses.
const WIN_KEY_NAMES = new Set(["win", "windows", "lwin", "rwin", "meta", "super", "cmd"]);

function normalizeAppName(app) {
  const raw = String(app || "").trim().toLowerCase();
  if (!raw) return "";
  return path.win32.basename(raw.replace(/\//g, "\\"));
}

function normalizeCombo(key) {
  return String(key || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/\bcontrol\b/g, "ctrl");
}

function checkProtectedWindow({
  app = "",
  title = "",
  isElevated = false,
  isSecureDesktop = false,
  hasPasswordFocus = false,
} = {}) {
  if (isSecureDesktop || isElevated) {
    return { blocked: true, reason: "UAC or elevated system window is protected" };
  }
  const normApp = normalizeAppName(app);
  if (normApp && PROTECTED_PROCESSES.has(normApp)) {
    return { blocked: true, reason: "UAC or Windows security prompt is protected" };
  }
  if (PROTECTED_TITLE_RE.test(String(title || ""))) {
    return { blocked: true, reason: "UAC or Windows security prompt is protected" };
  }
  if (isPrivateWindow({ app: normApp || String(app || ""), title: String(title || "") })) {
    return { blocked: true, reason: "Window is on the screen privacy guard list" };
  }
  if (hasPasswordFocus) {
    return { blocked: true, reason: "Focused field is a password or credential input" };
  }
  return { blocked: false, reason: null };
}

function checkProtectedElement(element) {
  if (!element || typeof element !== "object") {
    return { blocked: false, reason: null };
  }
  const roleText = String(element.controlType || element.role || "");
  if (element.isPassword === true || /password/i.test(roleText)) {
    return { blocked: true, reason: "Target element is a password field" };
  }
  const meta = `${element.name || ""} ${element.automationId || ""}`.trim();
  if (meta && SENSITIVE_FIELD_RE.test(meta)) {
    return { blocked: true, reason: "Target element appears to request credentials or secrets" };
  }
  return { blocked: false, reason: null };
}

function checkKeyCombo(key) {
  const normalized = normalizeCombo(key);
  if (!normalized) {
    return { blocked: true, reason: "Key combination is required" };
  }
  // Checked as a set, in any order and with extra modifiers, so "L+Win" or
  // "Ctrl+Win+L" can't slip past a fixed list.
  const parts = new Set(normalized.split("+"));
  const hasWin = [...parts].some((p) => WIN_KEY_NAMES.has(p));
  const locks = hasWin && parts.has("l");
  const sas = parts.has("ctrl") && parts.has("alt") && (parts.has("delete") || parts.has("del"));
  if (locks || sas) {
    return { blocked: true, reason: `Key combination "${key}" is blocked for OS security` };
  }
  return { blocked: false, reason: null };
}

module.exports = {
  PROTECTED_PROCESSES,
  PROTECTED_TITLE_RE,
  SENSITIVE_FIELD_RE,
  WIN_KEY_NAMES,
  normalizeAppName,
  normalizeCombo,
  checkProtectedWindow,
  checkProtectedElement,
  checkKeyCombo,
};
