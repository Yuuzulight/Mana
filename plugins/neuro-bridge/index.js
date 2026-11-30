"use strict";

// Wave 3C #80: LivLiv @livliv-dev/neuro-bridge (VedalAI/neuro-sdk game protocol bridge).
// Optional isolated plugin translating Mana actions/context to WebSocket Neuro-SDK JSON frames.

function createNeuroBridge({ gameName = "FFXIV", send = null } = {}) {
  const registeredActions = new Map();
  const outbound = [];

  function emit(command, data = {}) {
    const frame = { command, game: gameName, data };
    outbound.push(frame);
    if (typeof send === "function") {
      send(frame);
    }
    return frame;
  }

  function startup() {
    registeredActions.clear();
    return emit("startup");
  }

  function sendContext(message, silent = false) {
    return emit("context", { message: String(message || ""), silent: Boolean(silent) });
  }

  function registerActions(actions = []) {
    const valid = [];
    for (const act of actions) {
      if (!act?.name || typeof act.name !== "string") continue;
      if (registeredActions.has(act.name)) continue;
      const spec = {
        name: act.name,
        description: String(act.description || ""),
        schema: act.schema || { type: "object", properties: {} },
      };
      registeredActions.set(act.name, spec);
      valid.push(spec);
    }
    return emit("actions/register", { actions: valid });
  }

  function unregisterActions(names = []) {
    const removed = [];
    for (const n of names) {
      if (registeredActions.delete(n)) removed.push(n);
    }
    return emit("actions/unregister", { action_names: removed });
  }

  function forceAction({ query, state = "", actionNames = [] } = {}) {
    const allowed = actionNames.filter((n) => registeredActions.has(n));
    if (!allowed.length) {
      throw new Error("forceAction requires at least one registered action");
    }
    return emit("actions/force", {
      state: String(state),
      query: String(query || ""),
      action_names: allowed,
    });
  }

  function sendActionResult({ id, success = true, message = "" } = {}) {
    return emit("action/result", {
      id: String(id || ""),
      success: Boolean(success),
      message: String(message || ""),
    });
  }

  return {
    startup,
    sendContext,
    registerActions,
    unregisterActions,
    forceAction,
    sendActionResult,
    listRegistered: () => [...registeredActions.values()],
    getOutboundLog: () => [...outbound],
  };
}

module.exports = { createNeuroBridge };
