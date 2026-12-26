// #1333: per-session desktop GUI automation state machine.
// Off by default; tracks per-app approvals, instant human-input pause, Esc
// emergency stop, in-flight cancellation, and bounded activity logs.
const { normalizeAppName } = require("./desktop-control-guard");

const APP_APPROVAL_PREFIX = "desktop-control-app:";

function normalizeSessionId(sessionId) {
  const id = String(sessionId || "").trim();
  return id || "default";
}

function createDesktopControlSession({
  approvalGate = null,
  now = () => new Date().toISOString(),
  maxRecentActions = 50,
} = {}) {
  const sessions = new Map();

  function ensure(sessionId) {
    const key = normalizeSessionId(sessionId);
    let state = sessions.get(key);
    if (!state) {
      state = {
        sessionId: key,
        enabled: false,
        paused: false,
        pauseReason: null,
        allowedApps: new Set(),
        epoch: 0,
        activeAbort: null,
        activeApp: null,
        lastCursor: null,
        recentActions: [],
      };
      sessions.set(key, state);
    }
    return state;
  }

  function recordAction(sessionId, entry = {}) {
    const state = ensure(sessionId);
    const record = {
      at: now(),
      app: entry.app ? String(entry.app).slice(0, 120) : state.activeApp,
      action: String(entry.action || "action").slice(0, 60),
      status: String(entry.status || "ok").slice(0, 30),
      ...(entry.summary ? { summary: String(entry.summary).slice(0, 180) } : {}),
      ...(entry.reason ? { reason: String(entry.reason).slice(0, 180) } : {}),
    };
    if (entry.app) state.activeApp = String(entry.app).slice(0, 120);
    if (entry.cursor && Number.isFinite(entry.cursor.x) && Number.isFinite(entry.cursor.y)) {
      state.lastCursor = { x: Math.round(entry.cursor.x), y: Math.round(entry.cursor.y) };
    }
    state.recentActions.push(record);
    if (state.recentActions.length > maxRecentActions) {
      state.recentActions.splice(0, state.recentActions.length - maxRecentActions);
    }
    return record;
  }

  function getState(sessionId) {
    const state = ensure(sessionId);
    return {
      sessionId: state.sessionId,
      enabled: state.enabled,
      paused: state.paused,
      pauseReason: state.pauseReason,
      allowedApps: [...state.allowedApps],
      activeApp: state.activeApp,
      lastCursor: state.lastCursor ? { ...state.lastCursor } : null,
      recentActions: state.recentActions.map((a) => ({ ...a })),
    };
  }

  function isEnabled(sessionId) {
    return Boolean(ensure(sessionId).enabled);
  }

  function abortActive(state, reason) {
    state.epoch += 1;
    if (state.activeAbort) {
      try {
        state.activeAbort.abort(new Error(reason));
      } catch {}
      state.activeAbort = null;
    }
  }

  function setEnabled(sessionId, enabled) {
    const state = ensure(sessionId);
    const next = Boolean(enabled);
    if (next) {
      state.enabled = true;
      state.paused = false;
      state.pauseReason = null;
      recordAction(sessionId, { action: "enable", status: "ok", summary: "Desktop control enabled for session" });
    } else {
      state.enabled = false;
      state.paused = false;
      state.pauseReason = null;
      abortActive(state, "Desktop control disabled");
      recordAction(sessionId, { action: "disable", status: "ok", summary: "Desktop control disabled" });
    }
    return getState(sessionId);
  }

  function allowApp(sessionId, app) {
    const state = ensure(sessionId);
    const norm = normalizeAppName(app);
    if (!norm) throw new Error("app name is required");
    state.allowedApps.add(norm);
    recordAction(sessionId, { app: norm, action: "allow_app", status: "ok", summary: `Allowed ${norm} for session` });
    return getState(sessionId);
  }

  function revokeApp(sessionId, app) {
    const state = ensure(sessionId);
    const norm = normalizeAppName(app);
    if (norm && state.activeAbort?.uiaApp === norm) abortActive(state, "Windows UIA approval revoked");
    if (norm) state.allowedApps.delete(norm);
    recordAction(sessionId, { app: norm || null, action: "revoke_app", status: "ok", summary: `Revoked ${norm || "app"} permission` });
    return getState(sessionId);
  }

  function isAppAllowed(sessionId, app) {
    const state = ensure(sessionId);
    const norm = normalizeAppName(app);
    if (!norm) return false;
    return state.allowedApps.has(norm);
  }

  function pause(sessionId, reason = "user_input") {
    const state = ensure(sessionId);
    const why = String(reason || "user_input").slice(0, 80);
    state.paused = true;
    state.pauseReason = why;
    abortActive(state, `Desktop control paused: ${why}`);
    recordAction(sessionId, { action: "pause", status: "paused", reason: why, summary: `Paused (${why})` });
    return getState(sessionId);
  }

  function resume(sessionId) {
    const state = ensure(sessionId);
    if (!state.enabled) {
      throw new Error("Desktop control is off for this session; turn it on first");
    }
    state.paused = false;
    state.pauseReason = null;
    recordAction(sessionId, { action: "resume", status: "ok", summary: "Resumed desktop control" });
    return getState(sessionId);
  }

  function stop(sessionId, reason = "escape_key") {
    const state = ensure(sessionId);
    const why = String(reason || "escape_key").slice(0, 80);
    state.enabled = false;
    state.paused = true;
    state.pauseReason = why;
    abortActive(state, `Desktop control stopped: ${why}`);
    recordAction(sessionId, { action: "stop", status: "stopped", reason: why, summary: `Stopped (${why})` });
    return getState(sessionId);
  }

  function beginAction(sessionId, { uiaApp } = {}) {
    const state = ensure(sessionId);
    if (state.activeAbort && (uiaApp || state.activeAbort.uiaApp)) {
      throw new Error("Desktop action already in progress");
    }
    if (!state.enabled) {
      throw new Error("Desktop control is off for this session. Turn on Desktop Control first.");
    }
    if (state.paused) {
      throw new Error(`Desktop control is paused (${state.pauseReason || "user took over"}). Resume control to continue.`);
    }
    const ctrl = new AbortController();
    if (uiaApp) ctrl.uiaApp = normalizeAppName(uiaApp);
    const startEpoch = state.epoch;
    state.activeAbort = ctrl;
    return {
      signal: ctrl.signal,
      epoch: startEpoch,
      isCurrent: () => state.enabled && !state.paused && state.epoch === startEpoch && !ctrl.signal.aborted,
      finish: () => {
        if (state.activeAbort === ctrl) state.activeAbort = null;
      },
    };
  }

  async function requireAppApproval(sessionId, { app, action, summary, payload } = {}) {
    const state = ensure(sessionId);
    const norm = normalizeAppName(app) || "desktop";
    if (state.allowedApps.has(norm)) {
      return { approved: true };
    }
    if (!approvalGate) {
      throw new Error(`Operating "${norm}" requires explicit user approval first.`);
    }
    const actionType = `${APP_APPROVAL_PREFIX}${norm}`;
    if (typeof approvalGate.isGranted === "function" && approvalGate.isGranted(actionType)) {
      state.allowedApps.add(norm);
      return { approved: true };
    }
    if (typeof approvalGate.registerExecutor === "function") {
      approvalGate.registerExecutor(actionType, async () => ({ approved: true }));
    }
    const result = await approvalGate.requestApproval(actionType, {
      summary: summary || `Allow Mana to ${action || "operate"} in ${norm}`,
      payload: { app: norm, action, ...(payload || {}) },
    });
    if (!state.enabled || state.paused) {
      throw new Error(`Desktop control was ${state.paused ? "paused" : "turned off"} before approval finished`);
    }
    if (result?.status === "approved") {
      if (result.scope === "session" || result.scope === "always" || approvalGate.isGranted?.(actionType)) {
        state.allowedApps.add(norm);
      }
      return { approved: true };
    }
    throw new Error(
      result?.status === "pending"
        ? `Desktop action in ${norm} needs approval first (request ${result.requestId}).`
        : result?.never
          ? `User blocked desktop control in ${norm}.`
          : `Desktop action in ${norm} was not approved: ${result?.reason || "denied"}`,
    );
  }

  return {
    getState,
    isEnabled,
    setEnabled,
    allowApp,
    revokeApp,
    isAppAllowed,
    pause,
    resume,
    stop,
    beginAction,
    requireAppApproval,
    recordAction,
  };
}

module.exports = {
  APP_APPROVAL_PREFIX,
  normalizeSessionId,
  createDesktopControlSession,
};
