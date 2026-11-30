const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { createDesktopControlSession } = require("../desktop-control-session");
const { createDesktopControlToolSource } = require("../ai/desktop-control-tool-source");
const { createApprovalGate } = require("../approval-gate");

function makeDriver(overrides = {}) {
  const calls = [];
  return {
    calls,
    isAvailable: () => true,
    async readScreen() {
      if (overrides.readScreen) return overrides.readScreen();
      return {
        app: "notepad.exe",
        title: "Untitled - Notepad",
        pid: 4242,
        isElevated: false,
        isSecureDesktop: false,
        hasPasswordFocus: false,
        elements: [
          {
            ref: "u1",
            role: "Edit",
            name: "Text Editor",
            automationId: "editor",
            isPassword: false,
            enabled: true,
            bounds: { x: 100, y: 100, width: 400, height: 200 },
          },
          {
            ref: "u2",
            role: "Edit",
            name: "Password",
            automationId: "pwd",
            isPassword: true,
            enabled: true,
            bounds: { x: 100, y: 320, width: 200, height: 30 },
          },
          {
            ref: "u3",
            role: "Button",
            name: "Save",
            automationId: "btnSave",
            isPassword: false,
            enabled: true,
            bounds: { x: 520, y: 80, width: 80, height: 32 },
          },
        ],
      };
    },
    async moveCursor(args) {
      calls.push(["moveCursor", args]);
      return overrides.moveCursor ? overrides.moveCursor(args) : { x: args.x, y: args.y, interrupted: false };
    },
    async click(args) {
      calls.push(["click", args]);
      return overrides.click ? overrides.click(args) : { x: args.x, y: args.y, interrupted: false };
    },
    async typeText(args) {
      calls.push(["typeText", args]);
      return overrides.typeText ? overrides.typeText(args) : { typed: args.text.length, interrupted: false };
    },
    async pressKey(args) {
      calls.push(["pressKey", args]);
      return overrides.pressKey ? overrides.pressKey(args) : { key: args.key, interrupted: false };
    },
    async scroll(args) {
      calls.push(["scroll", args]);
      return overrides.scroll ? overrides.scroll(args) : { interrupted: false };
    },
    async drag(args) {
      calls.push(["drag", args]);
      return overrides.drag ? overrides.drag(args) : { interrupted: false };
    },
  };
}

describe("desktop-control-session & tool source (#1333)", () => {
  it("is off by default and hides desktop_control__* schemas until turned on", async () => {
    const sessionControl = createDesktopControlSession({ approvalGate: createApprovalGate({ dataDir: null }) });
    const driver = makeDriver();
    const source = createDesktopControlToolSource({
      sessionControl,
      sessionId: "s1",
      driver,
    });

    assert.equal(sessionControl.isEnabled("s1"), false);
    assert.deepEqual(source.listToolSchemas(), []);

    const blocked = JSON.parse(await source.executeTool("desktop_control__read_screen", {}));
    assert.equal(blocked.status, "error");
    assert.match(blocked.error, /off for this session/i);

    sessionControl.setEnabled("s1", true);
    assert.equal(source.listToolSchemas().length, 7);
    assert.equal(sessionControl.isEnabled("s2"), false);
  });

  it("reads accessibility tree, filters password elements, and blocks actions without approval unless allowed", async () => {
    const approvalGate = createApprovalGate({ dataDir: null });
    const sessionControl = createDesktopControlSession({ approvalGate });
    sessionControl.setEnabled("s1", true);
    const driver = makeDriver();
    const source = createDesktopControlToolSource({
      sessionControl,
      sessionId: "s1",
      driver,
    });

    const readRes = JSON.parse(await source.executeTool("desktop_control__read_screen", {}));
    assert.equal(readRes.status, "ok");
    assert.equal(readRes.source, "accessibility_tree");
    assert.equal(readRes.elements.length, 2);
    assert.equal(readRes.elements.some((line) => /Password/i.test(line)), false);

    // Without app allowlist, clicking returns pending approval error and never invokes driver.click
    const pendingRes = JSON.parse(await source.executeTool("desktop_control__click", { ref: "u3" }));
    assert.equal(pendingRes.status, "error");
    assert.match(pendingRes.error, /needs approval/i);
    assert.equal(driver.calls.length, 0);

    // Once user allows notepad.exe for the session, clicks and types run and redact typed text in activity log
    sessionControl.allowApp("s1", "notepad.exe");
    const clickRes = JSON.parse(await source.executeTool("desktop_control__click", { ref: "u3" }));
    assert.equal(clickRes.status, "ok");
    assert.deepEqual(driver.calls[0][1].x, 560);
    assert.deepEqual(driver.calls[0][1].y, 96);

    const typeRes = JSON.parse(await source.executeTool("desktop_control__type", { text: "hello world", submit: true }));
    assert.equal(typeRes.status, "ok");
    const log = sessionControl.getState("s1").recentActions;
    assert.equal(log.some((entry) => JSON.stringify(entry).includes("hello world")), false);
  });

  it("uses screenshot fallback when accessibility tree is sparse", async () => {
    const sessionControl = createDesktopControlSession();
    sessionControl.setEnabled("s1", true);
    const driver = makeDriver({
      readScreen: async () => ({
        app: "custom-canvas.exe",
        title: "Canvas App",
        elements: [],
      }),
    });
    const source = createDesktopControlToolSource({
      sessionControl,
      sessionId: "s1",
      driver,
      captureScreenshot: async () => "data:image/png;base64,AAAA",
      runVisionReply: async () => "Play button at center (400, 300)",
    });

    const readRes = JSON.parse(await source.executeTool("desktop_control__read_screen", {}));
    assert.equal(readRes.status, "ok");
    assert.equal(readRes.source, "screenshot_fallback");
    assert.match(readRes.screenshotSummary, /Play button/);
  });

  it("falls back to a screenshot when the tree is only window chrome, not when it has real controls", async () => {
    const chrome = [
      { ref: "u1", role: "Pane", name: "Claude", bounds: { x: 0, y: 0, width: 800, height: 600 } },
      { ref: "u2", role: "Button", name: "Minimize", bounds: { x: 700, y: 0, width: 30, height: 30 } },
      { ref: "u3", role: "Button", name: "Maximize", bounds: { x: 730, y: 0, width: 30, height: 30 } },
      { ref: "u4", role: "Button", name: "Close", bounds: { x: 760, y: 0, width: 30, height: 30 } },
    ];
    const controls = [
      { ref: "u5", role: "Document", name: "Text editor", bounds: { x: 0, y: 40, width: 800, height: 500 } },
      { ref: "u6", role: "MenuItem", name: "File", bounds: { x: 0, y: 0, width: 40, height: 30 } },
      { ref: "u7", role: "MenuItem", name: "Edit", bounds: { x: 40, y: 0, width: 40, height: 30 } },
    ];
    const read = async (elements) => {
      const sessionControl = createDesktopControlSession();
      sessionControl.setEnabled("s1", true);
      const source = createDesktopControlToolSource({
        sessionControl,
        sessionId: "s1",
        driver: makeDriver({ readScreen: async () => ({ app: "app.exe", title: "App", elements }) }),
        captureScreenshot: async () => "data:image/png;base64,AAAA",
        runVisionReply: async () => "Chat box at bottom",
      });
      return JSON.parse(await source.executeTool("desktop_control__read_screen", {}));
    };
    assert.equal((await read(chrome)).source, "screenshot_fallback");
    assert.equal((await read([...chrome, ...controls])).source, "accessibility_tree");
  });

  it("pauses immediately on human input mid-action and stops immediately on Esc", async () => {
    const sessionControl = createDesktopControlSession();
    sessionControl.setEnabled("s1", true);
    sessionControl.allowApp("s1", "notepad.exe");

    const driver = makeDriver({
      moveCursor: async () => ({ interrupted: true, reason: "user_input", x: 200, y: 150 }),
    });
    const source = createDesktopControlToolSource({
      sessionControl,
      sessionId: "s1",
      driver,
    });

    const moveRes = JSON.parse(await source.executeTool("desktop_control__move", { x: 200, y: 150 }));
    assert.equal(moveRes.status, "paused");
    assert.equal(moveRes.reason, "user_input");
    assert.equal(sessionControl.getState("s1").paused, true);

    // Next attempt fails while paused until resumed
    const blockedWhilePaused = JSON.parse(await source.executeTool("desktop_control__click", { x: 200, y: 150 }));
    assert.equal(blockedWhilePaused.status, "error");
    assert.match(blockedWhilePaused.error, /paused/i);

    sessionControl.resume("s1");
    assert.equal(sessionControl.getState("s1").paused, false);

    // Esc stop disables desktop control and aborts in-flight handle
    const handle = sessionControl.beginAction("s1");
    let aborted = false;
    handle.signal.addEventListener("abort", () => {
      aborted = true;
    });
    sessionControl.stop("s1", "escape_key");
    assert.equal(aborted, true);
    assert.equal(sessionControl.isEnabled("s1"), false);
  });

  it("refuses protected UAC windows and dangerous key combos even when app is enabled", async () => {
    const sessionControl = createDesktopControlSession();
    sessionControl.setEnabled("s1", true);
    sessionControl.allowApp("s1", "consent.exe");
    sessionControl.allowApp("s1", "notepad.exe");

    const protectedDriver = makeDriver({
      readScreen: async () => ({
        app: "consent.exe",
        title: "User Account Control",
        isElevated: true,
        elements: [],
      }),
    });
    const protectedSource = createDesktopControlToolSource({
      sessionControl,
      sessionId: "s1",
      driver: protectedDriver,
    });
    const uacRes = JSON.parse(await protectedSource.executeTool("desktop_control__read_screen", {}));
    assert.equal(uacRes.status, "error");
    assert.equal(uacRes.blocked, true);

    const normalSource = createDesktopControlToolSource({
      sessionControl,
      sessionId: "s1",
      driver: makeDriver(),
    });
    const keyRes = JSON.parse(await normalSource.executeTool("desktop_control__key", { key: "Ctrl+Alt+Delete" }));
    assert.equal(keyRes.status, "error");
    assert.equal(keyRes.blocked, true);
  });
});
