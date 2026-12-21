// #1333: Operate any desktop app with mouse and keyboard, with explicit approval,
// accessibility tree + screenshot fallback, protected-window guards, and instant human take-over.
const {
  checkProtectedWindow,
  checkProtectedElement,
  checkKeyCombo,
} = require("../desktop-control-guard");

const DESKTOP_CONTROL_TOOL_PREFIX = "desktop_control__";
const MAX_ELEMENTS_IN_TEXT = 60;
// Below this many usable controls the tree can't drive the app, so read_screen
// adds a screenshot. Electron/canvas apps often expose only window chrome.
const MIN_USABLE_ELEMENTS = 3;
const WINDOW_CHROME_RE = /^(?:minimi[sz]e|maximi[sz]e|restore(?: down)?|close|system(?: menu)?)$/i;
const REF_RE = /^u\d+$/i;

function tool(name, description, properties = {}, required = []) {
  return {
    type: "function",
    function: {
      name: `${DESKTOP_CONTROL_TOOL_PREFIX}${name}`,
      description,
      parameters: { type: "object", properties, required },
    },
  };
}

const TOOL_SCHEMAS = [
  tool(
    "read_screen",
    "Read the active desktop window and its UI elements (accessibility tree first, optional screenshot fallback). Refuses password fields, UAC prompts, and private windows.",
    {
      include_screenshot_fallback: {
        type: "boolean",
        description: "Set true to also capture and describe a screenshot if the accessibility tree is sparse.",
      },
    },
  ),
  tool(
    "move",
    "Move the visible desktop cursor to an accessibility element ref or screen coordinates (x, y).",
    {
      ref: { type: "string", description: "Element ref from desktop_control__read_screen, e.g. u3." },
      x: { type: "number", description: "Screen X coordinate (used if ref is omitted)." },
      y: { type: "number", description: "Screen Y coordinate (used if ref is omitted)." },
    },
  ),
  tool(
    "click",
    "Move the visible cursor and click an element ref or screen coordinates (x, y) in the active app.",
    {
      ref: { type: "string", description: "Element ref from desktop_control__read_screen, e.g. u3." },
      x: { type: "number", description: "Screen X coordinate (used if ref is omitted)." },
      y: { type: "number", description: "Screen Y coordinate (used if ref is omitted)." },
      button: { type: "string", enum: ["left", "right"], description: "Mouse button (default left)." },
      double: { type: "boolean", description: "True to double-click." },
    },
  ),
  tool(
    "type",
    "Type text into the focused control (or click an element ref first, then type).",
    {
      text: { type: "string", description: "Text to type cleanly without secrets." },
      ref: { type: "string", description: "Optional element ref to click/focus before typing." },
      submit: { type: "boolean", description: "Press Enter after typing." },
    },
    ["text"],
  ),
  tool(
    "key",
    "Press a keyboard key or shortcut (e.g. Enter, Tab, Escape, Ctrl+S).",
    {
      key: { type: "string", description: "Key or shortcut name." },
    },
    ["key"],
  ),
  tool(
    "scroll",
    "Scroll up or down at the current cursor or target coordinates.",
    {
      direction: { type: "string", enum: ["up", "down"] },
      amount: { type: "number", description: "Wheel delta magnitude (default 240)." },
      x: { type: "number" },
      y: { type: "number" },
    },
    ["direction"],
  ),
  tool(
    "drag",
    "Drag the visible cursor from a source ref/coordinates to a destination ref/coordinates.",
    {
      from_ref: { type: "string" },
      to_ref: { type: "string" },
      from_x: { type: "number" },
      from_y: { type: "number" },
      to_x: { type: "number" },
      to_y: { type: "number" },
    },
  ),
];

const ACTIONS = new Set(TOOL_SCHEMAS.map((s) => s.function.name.slice(DESKTOP_CONTROL_TOOL_PREFIX.length)));

function isDesktopControlToolName(name) {
  return typeof name === "string" && name.startsWith(DESKTOP_CONTROL_TOOL_PREFIX);
}

function elementCenter(element) {
  const b = element?.bounds;
  if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y)) return null;
  const w = Number.isFinite(b.width) ? b.width : 0;
  const h = Number.isFinite(b.height) ? b.height : 0;
  return { x: Math.round(b.x + w / 2), y: Math.round(b.y + h / 2) };
}

// Title-bar buttons and bare container panes exist in every window, so they
// don't count toward a usable tree.
function isUsableElement(el) {
  const role = String(el?.role || "").toLowerCase();
  const name = String(el?.name || "").trim();
  if (role === "button" && WINDOW_CHROME_RE.test(name)) return false;
  if (["pane", "window", "titlebar"].includes(role)) return false;
  return true;
}

function formatElementLine(el) {
  const role = String(el.role || "control").toLowerCase();
  const name = el.name ? ` ${JSON.stringify(String(el.name))}` : "";
  const disabled = el.enabled === false ? " [disabled]" : "";
  return `${role}${name} [ref=${el.ref}]${disabled}`;
}

function createDesktopControlToolSource({
  sessionControl,
  sessionId = "default",
  driver,
  captureScreenshot = null,
  runVisionReply = null,
  isGaming = () => false,
} = {}) {
  let lastWindow = null;
  let knownElements = new Map();

  function listToolSchemas() {
    if (!sessionControl?.isEnabled?.(sessionId) || !driver?.isAvailable?.()) {
      return [];
    }
    return TOOL_SCHEMAS;
  }

  function resolvePoint({ ref, x, y, allowFallback = false }) {
    if (ref !== undefined && ref !== null && String(ref).trim() !== "") {
      const clean = String(ref).trim().toLowerCase();
      if (!REF_RE.test(clean)) {
        throw new Error(`Invalid desktop element ref "${ref}"`);
      }
      const el = knownElements.get(clean);
      if (!el) {
        throw new Error(`"${ref}" isn't in the latest screen read; call desktop_control__read_screen first`);
      }
      const elCheck = checkProtectedElement(el);
      if (elCheck.blocked) {
        throw new Error(elCheck.reason);
      }
      const center = elementCenter(el);
      if (!center) throw new Error(`Element "${ref}" has no screen bounds`);
      return { ...center, element: el };
    }
    if (Number.isFinite(Number(x)) && Number.isFinite(Number(y))) {
      return { x: Math.round(Number(x)), y: Math.round(Number(y)), element: null };
    }
    if (allowFallback) return null;
    throw new Error("Provide either an element ref (from read_screen) or x, y screen coordinates");
  }

  function indexElements(windowState) {
    knownElements = new Map();
    const visible = [];
    for (const el of windowState?.elements || []) {
      const elCheck = checkProtectedElement(el);
      if (elCheck.blocked) continue;
      if (el?.ref) {
        knownElements.set(String(el.ref).toLowerCase(), el);
      }
      if (visible.length < MAX_ELEMENTS_IN_TEXT) {
        visible.push(formatElementLine(el));
      }
    }
    return visible;
  }

  async function executeTool(qualifiedName, args = {}, binding) {
    const action = String(qualifiedName || "").slice(DESKTOP_CONTROL_TOOL_PREFIX.length);
    if (!ACTIONS.has(action)) {
      throw new Error(`unknown desktop control tool: ${qualifiedName}`);
    }
    if (isGaming()) {
      sessionControl?.recordAction?.(sessionId, {
        action,
        status: "blocked",
        reason: "gaming_mode",
        summary: "Blocked while a game is running",
      });
      return JSON.stringify({
        status: "error",
        error: "Desktop GUI control is paused while a game is running.",
      });
    }

    let handle;
    try {
      handle = sessionControl.beginAction(sessionId);
    } catch (e) {
      return JSON.stringify({ status: "error", error: e.message });
    }

    try {
      // Never fall back to an active-window read or screenshot for a bound observation.
      const verified = async () => await driver.verifyWindow(binding.id) === true;
      if (binding && !await verified()) throw new Error("Window unavailable");
      const screen = binding ? await driver.readScreenForWindow(binding.id, { signal: handle.signal }) :
        await driver.readScreen({ signal: handle.signal });
      if (binding && (screen?.status !== "ok" || screen.windowId !== binding.id ||
          screen.source !== "accessibility_tree" || !Array.isArray(screen.elements) ||
          screen.screenshot || screen.screenshotSummary || !await verified())) throw new Error("Unverified window");
      lastWindow = screen || {};
      const winCheck = checkProtectedWindow(lastWindow);
      if (winCheck.blocked) {
        sessionControl.recordAction(sessionId, {
          app: lastWindow.app || "protected",
          action,
          status: "blocked",
          reason: winCheck.reason,
          summary: `Blocked: ${winCheck.reason}`,
        });
        return JSON.stringify({ status: "error", blocked: true, error: winCheck.reason });
      }

      if (action === "read_screen") {
        const elementLines = indexElements(lastWindow);
        let screenshotSummary = null;
        let source = "accessibility_tree";
        const usable = (lastWindow.elements || []).filter((el) => knownElements.has(String(el?.ref || "").toLowerCase()) && isUsableElement(el));
        const sparse = usable.length < MIN_USABLE_ELEMENTS;
        if (!binding && (sparse || args?.include_screenshot_fallback === true) && typeof captureScreenshot === "function") {
          const dataUrl = await captureScreenshot();
          if (dataUrl && typeof runVisionReply === "function") {
            screenshotSummary = String(
              await runVisionReply(
                `Describe the visible UI controls in the "${lastWindow.title || lastWindow.app || "active"}" window so an assistant can click or type accurately.`,
                [dataUrl],
                350,
              ),
            );
            source = sparse ? "screenshot_fallback" : "accessibility_tree+screenshot";
          } else if (dataUrl) {
            source = sparse ? "screenshot_fallback" : "accessibility_tree+screenshot";
            screenshotSummary = "Screenshot captured for visual fallback.";
          }
        }
        sessionControl.recordAction(sessionId, {
          app: lastWindow.app,
          action: "read_screen",
          status: "ok",
          summary: `Read ${lastWindow.app || "screen"} (${elementLines.length} elements)`,
        });
        return JSON.stringify({
          status: "ok",
          source,
          app: lastWindow.app || "",
          title: lastWindow.title || "",
          elements: elementLines,
          ...(screenshotSummary ? { screenshotSummary } : {}),
        });
      }

      indexElements(lastWindow);
      const appName = lastWindow.app || "desktop";
      if (action === "key") {
        const keyCheck = checkKeyCombo(args?.key);
        if (keyCheck.blocked) {
          sessionControl.recordAction(sessionId, {
            app: appName,
            action,
            status: "blocked",
            reason: keyCheck.reason,
            summary: `Blocked: ${keyCheck.reason}`,
          });
          return JSON.stringify({ status: "error", blocked: true, error: keyCheck.reason });
        }
      }

      let resolved = null;
      let resolvedDrag = null;
      if (action === "move" || action === "click") {
        resolved = resolvePoint({ ref: args?.ref, x: args?.x, y: args?.y });
      } else if (action === "type") {
        if (typeof args?.text !== "string" || !args.text.length) {
          throw new Error("text is required for desktop_control__type");
        }
        resolved = resolvePoint({ ref: args?.ref, x: args?.x, y: args?.y, allowFallback: true });
      } else if (action === "scroll") {
        resolved = resolvePoint({ ref: args?.ref, x: args?.x, y: args?.y, allowFallback: true });
      } else if (action === "drag") {
        const from = resolvePoint({ ref: args?.from_ref, x: args?.from_x, y: args?.from_y });
        const to = resolvePoint({ ref: args?.to_ref, x: args?.to_x, y: args?.to_y });
        resolvedDrag = { from, to };
      }

      const actionSummary =
        action === "type"
          ? `type ${args.text.length} character(s) in ${appName}`
          : action === "key"
            ? `press ${args.key} in ${appName}`
            : `${action} in ${appName}`;

      await sessionControl.requireAppApproval(sessionId, {
        app: appName,
        action,
        summary: `Allow Mana to ${actionSummary}`,
        payload: { app: appName, action, title: lastWindow.title || "" },
      });

      if (!handle.isCurrent()) {
        return JSON.stringify({ status: "paused", reason: sessionControl.getState(sessionId).pauseReason || "paused" });
      }

      let driverResult;
      if (action === "move") {
        driverResult = await driver.moveCursor({ x: resolved.x, y: resolved.y, signal: handle.signal });
      } else if (action === "click") {
        driverResult = await driver.click({
          x: resolved.x,
          y: resolved.y,
          button: args?.button === "right" ? "right" : "left",
          double: args?.double === true,
          signal: handle.signal,
        });
      } else if (action === "type") {
        if (resolved) {
          const clickRes = await driver.click({ x: resolved.x, y: resolved.y, button: "left", double: false, signal: handle.signal });
          if (clickRes?.interrupted) driverResult = clickRes;
        }
        if (!driverResult?.interrupted) {
          driverResult = await driver.typeText({
            text: args.text,
            submit: args?.submit === true,
            signal: handle.signal,
          });
        }
      } else if (action === "key") {
        driverResult = await driver.pressKey({ key: String(args.key), signal: handle.signal });
      } else if (action === "scroll") {
        const mag = Math.min(1200, Math.max(40, Number(args?.amount) || 240));
        const dy = args?.direction === "down" ? -mag : mag;
        driverResult = await driver.scroll({
          ...(resolved ? { x: resolved.x, y: resolved.y } : {}),
          dy,
          signal: handle.signal,
        });
      } else if (action === "drag") {
        driverResult = await driver.drag({
          fromX: resolvedDrag.from.x,
          fromY: resolvedDrag.from.y,
          toX: resolvedDrag.to.x,
          toY: resolvedDrag.to.y,
          signal: handle.signal,
        });
      }

      if (driverResult?.interrupted) {
        const reason = driverResult.reason || "user_input";
        if (reason === "escape_key") {
          sessionControl.stop(sessionId, reason);
        } else {
          sessionControl.pause(sessionId, reason);
        }
        return JSON.stringify({
          status: "paused",
          reason,
          message:
            reason === "escape_key"
              ? "Stopped desktop control because the user pressed Esc."
              : "Paused desktop control because the user moved the mouse or pressed a key.",
        });
      }

      sessionControl.recordAction(sessionId, {
        app: appName,
        action,
        status: "ok",
        summary: actionSummary,
        cursor: driverResult?.cursor || resolved || resolvedDrag?.to || null,
      });

      return JSON.stringify({
        status: "ok",
        app: appName,
        action,
        ...(driverResult?.cursor ? { cursor: driverResult.cursor } : {}),
      });
    } catch (e) {
      sessionControl.recordAction(sessionId, {
        app: lastWindow?.app || null,
        action,
        status: "error",
        reason: e.message || String(e),
      });
      return JSON.stringify({ status: "error", error: e.message || String(e) });
    } finally {
      handle.finish();
    }
  }

  return {
    listToolSchemas,
    executeTool: (name, args) => executeTool(name, args),
    async prepareBoundButton(binding, requestedSession) {
      const { id, button } = binding;
      const verify = async () => {
        if (sessionId !== requestedSession || isGaming() || !sessionControl.isEnabled(sessionId) ||
            !driver.isAvailable() || await driver.verifyWindow(id) !== true) throw new Error("Inactive target");
        const state = await driver.readScreenForWindow(id, {});
        if (state.status !== "ok" || !state.app || state.windowId !== id || state.source !== "accessibility_tree" ||
            checkProtectedWindow(state).blocked || state.screenshot || state.screenshotSummary ||
            state.elements.filter(el => el.role === "button" && el.name === button && el.enabled === true &&
              !checkProtectedElement(el).blocked).length !== 1) throw new Error("Unexpected control");
        return state.app;
      };
      const app = await verify();
      if (!driver.pressButtonForWindow || !sessionControl.isAppAllowed(sessionId, app))
        throw new Error("App approval required");
      return async dispatch => {
        const handle = sessionControl.beginAction(sessionId);
        try {
          if (await verify() !== app || !sessionControl.isAppAllowed(sessionId, app) || handle.signal.aborted)
            throw new Error("Desktop approval revoked");
          const result = await dispatch(() => driver.pressButtonForWindow(id, button, { signal: handle.signal }));
          if (handle.signal.aborted || await driver.verifyWindow(id) !== true) throw new Error("Window changed");
          return result;
        } finally { handle.finish(); }
      };
    },
    async observeBound(binding, requestedSession) {
      if (requestedSession !== sessionId || !binding?.id || !driver?.readScreenForWindow || !driver.verifyWindow)
        throw new Error("Targeted accessibility unavailable");
      const result = JSON.parse(await executeTool(DESKTOP_CONTROL_TOOL_PREFIX + "read_screen", {}, binding));
      if (result.status !== "ok" || result.source !== "accessibility_tree") throw new Error("Observation refused");
      return { status: "ok", source: "desktop", target: binding.id, text: JSON.stringify(result) };
    },
    isKnownToolName: isDesktopControlToolName,
  };
}

module.exports = {
  DESKTOP_CONTROL_TOOL_PREFIX,
  TOOL_SCHEMAS,
  isDesktopControlToolName,
  createDesktopControlToolSource,
};
