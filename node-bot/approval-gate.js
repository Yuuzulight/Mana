// Issue #152: a shared approval primitive for agent-*authored* content --
// a skill file (#140), a generated script (#142) -- so it surfaces for a
// quick approve/deny before it's trusted, rather than landing silently.
// Deliberately not a general command-level approval for every tool call
// Mana already makes (web search, memory reads, etc.) -- see the issue's
// "out of scope" section -- just the write path for content she authored
// herself. (#669 later routed risky tool calls through it as well -- see
// ai/tool-risk.js -- which is where grantKey/forceReview/session grants
// below come from.)
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const { createToolCallLog } = require("./tool-call-log");

const DEFAULT_DATA_DIR = path.join(__dirname, "data", "approval-gate");

// Simple keyword/pattern heuristics, off by default (issue #152's optional
// content scan) -- flags a pending request for the human approver's
// attention, never auto-denies. A real static analyzer is out of scope for
// a "lightweight" gate; this is a tripwire, not a sandbox.
const SCAN_PATTERNS = [
  { flag: "shell-execution", pattern: /\b(child_process|exec\(|execSync|spawn\()/ },
  { flag: "filesystem-write", pattern: /\b(fs\.(writeFile|unlink|rmdir|rm)\w*|rm\s+-rf)\b/ },
  { flag: "remote-code-fetch", pattern: /\b(curl|wget)\b.*\|\s*(sh|bash)/ },
  { flag: "credential-like-string", pattern: /\b(api[_-]?key|secret|password|token)\s*[:=]\s*['"][^'"]{8,}/i },
];

function scanContent(text) {
  const value = String(text || "");
  return SCAN_PATTERNS.filter(({ pattern }) => pattern.test(value)).map((p) => p.flag);
}

function readJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    const raw = fs.readFileSync(filePath, "utf8").trim();
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  fs.renameSync(tmp, filePath);
}

// options.dataDir: injectable so tests never write into node-bot's real
// data directory (same pattern as acp-memory-store.js/cron-scheduler.js).
// options.contentScanEnabled: off by default, per the issue.
// options.guardianEnabled/guardianPreCheck (issue #284): off by default,
// same convention as contentScanEnabled. guardianPreCheck is an injected
// async (actionType, {summary, payload, scanText}) => {safe, reason} --
// server.js wires the real model-judged one (ai/guardian-precheck.js),
// tests inject a fake. options.guardianAuditLog: injectable
// tool-call-log.js instance so tests never write into the real data dir;
// defaults to its own file under dataDir.
function createApprovalGate(options = {}) {
  // #1426: the chat a request comes from, so the launcher can show it as a
  // card in that chat as well as in "Waiting for you".
  const origin = new AsyncLocalStorage();
  const withOrigin = (where, fn) => origin.run(where, fn);
  // requestId -> settle(outcome) for a request made inside a chat turn: that
  // turn waits, with no time limit, for the human's answer.
  const waiters = new Map();
  const settleWaiter = (requestId, outcome) => {
    const settle = waiters.get(requestId);
    if (!settle) return;
    waiters.delete(requestId);
    settle(outcome);
  };
  const dataDir = options.dataDir || DEFAULT_DATA_DIR;
  const alwaysAllowPath = path.join(dataDir, "always-allow.json");
  // #1154: "never" answers, remembered like always-allow ones.
  const neverPath = path.join(dataDir, "never-allow.json");
  const now = options.now || (() => new Date().toISOString());
  const makeId = options.makeId || (() => crypto.randomBytes(4).toString("hex"));
  const contentScanEnabled = Boolean(options.contentScanEnabled);
  const guardianEnabled = Boolean(options.guardianEnabled);
  const guardianPreCheck =
    typeof options.guardianPreCheck === "function" ? options.guardianPreCheck : null;
  // Issue #700: told about each human denial (Mana's mood reacts to it).
  const onDeny = typeof options.onDeny === "function" ? options.onDeny : null;
  const guardianAuditLog =
    options.guardianAuditLog ||
    createToolCallLog({ logPath: path.join(dataDir, "guardian-audit.jsonl"), now });

  // Executors are registered once per actionType at wiring time (server.js),
  // not stored per-request -- a pending request only needs to remember its
  // plain-JSON-serializable payload, not a closure.
  const executors = new Map();
  // Pending requests are intentionally in-memory only: they represent a
  // live "waiting on a human right now" state, not a durable queue that
  // should survive a server restart.
  const pending = new Map();
  // Durable callers can restore one pending request with the same ID and
  // record denial before the gate removes it. The gate itself stays in memory.
  const denialRecorders = new Map();
  const decidingDurable = new Set();

  // Issue #384: consecutive denials per action type. In-memory for the same
  // reason `pending` is -- "they have said no three times in a row just
  // now" is live state about this session, not a verdict that should follow
  // the user across a restart.
  //
  // Without it, a denial resolves exactly one request and the agent may ask
  // again immediately. #355 made that sharper rather than softer: a skill
  // marked `permission: confirm` asks on *every* invocation, so one the
  // user keeps declining keeps asking until they give in.
  const denialCounts = new Map();
  // Small on purpose. A wrongly-broken loop costs one manual retry; an
  // unbroken one costs an assistant that nags.
  const maxConsecutiveDenials = Math.max(
    1,
    Number(options.maxConsecutiveDenials) || 3,
  );

  function registerExecutor(actionType, fn) {
    executors.set(actionType, fn);
  }

  function denialCount(actionType) {
    return denialCounts.get(actionType) || 0;
  }

  // Exported so a user who genuinely wants to allow the action after all is
  // not locked out until restart.
  function resetDenials(actionType) {
    if (actionType === undefined) {
      denialCounts.clear();
      return true;
    }
    return denialCounts.delete(actionType);
  }

  // Issue #669: "Approve for this session" grants. In-memory only, never
  // written to always-allow.json -- they end when Mana restarts, which is
  // the whole difference from an always-allow.
  const sessionGrants = new Set();

  function loadAlwaysAllowed() {
    return readJson(alwaysAllowPath, []);
  }

  function isAlwaysAllowed(actionType) {
    return loadAlwaysAllowed().includes(actionType);
  }

  function isGranted(key) {
    return sessionGrants.has(key) || isAlwaysAllowed(key);
  }

  function persistAlwaysAllow(actionType) {
    const list = loadAlwaysAllowed();
    if (!list.includes(actionType)) {
      list.push(actionType);
      writeJson(alwaysAllowPath, list);
    }
    forgetFrom(neverPath, actionType);
  }

  function isNever(key) {
    return readJson(neverPath, []).includes(key);
  }

  function forgetFrom(filePath, key) {
    const list = readJson(filePath, []);
    if (list.includes(key)) writeJson(filePath, list.filter((k) => k !== key));
  }

  // #1322: clear in-memory session grants when a branch is discarded or truncated
  // so any action needing approval asks again.
  function clearSessionGrants() {
    sessionGrants.clear();
  }

  // #1154: the remembered answers (always and never), for Settings to list
  // and revoke. Session grants end on restart anyway.
  function listRemembered() {
    return [
      ...loadAlwaysAllowed().map((key) => ({ key, answer: "always" })),
      ...readJson(neverPath, []).map((key) => ({ key, answer: "never" })),
    ];
  }

  function forget(key) {
    const known = listRemembered().some((r) => r.key === key) || sessionGrants.has(key);
    forgetFrom(alwaysAllowPath, key);
    forgetFrom(neverPath, key);
    sessionGrants.delete(key);
    return known;
  }

  // #669: the saved tool approval mode (Settings > Approvals), null until
  // one is saved. ai/tool-risk.js validates it and resolves the default.
  const settingsPath = path.join(dataDir, "settings.json");
  function getToolApprovalMode() {
    const mode = (readJson(settingsPath, {}) || {}).toolApprovalMode;
    return typeof mode === "string" ? mode : null;
  }
  function setToolApprovalMode(mode) {
    writeJson(settingsPath, { ...(readJson(settingsPath, {}) || {}), toolApprovalMode: mode });
  }
  // #1191: the saved "Git and GitHub" choices per tier ({ local, github,
  // danger }); ai/git-tool-source.js validates them and fills in defaults.
  function getGitApprovalModes() {
    const saved = (readJson(settingsPath, {}) || {}).gitApproval;
    return saved && typeof saved === "object" ? saved : {};
  }
  function setGitApprovalMode(tier, mode) {
    const settings = readJson(settingsPath, {}) || {};
    writeJson(settingsPath, { ...settings, gitApproval: { ...getGitApprovalModes(), [tier]: mode } });
  }

  async function runExecutor(actionType, payload) {
    const fn = executors.get(actionType);
    if (typeof fn !== "function") {
      throw new Error(`no executor registered for action type: ${actionType}`);
    }
    return fn(payload);
  }

  // The entry point every gated write goes through. Already-trusted action
  // types execute immediately; everything else pauses as a pending request
  // until a human decides.
  //
  // Issue #669 options, all optional:
  //   grantKey    -- what an always-allow/session grant is stored under and
  //                  checked against, when that should be narrower than the
  //                  actionType (a shell call is granted per exact command
  //                  binding, not for every command of its tier).
  //   forceReview -- a human must look at this one: no grant, always-allow
  //                  or Guardian verdict can skip the prompt, and deciding
  //                  it never creates a grant (destructive calls).
  //   details     -- plain JSON shown with the pending request (risk tier,
  //                  destructive reasons, hosts it will contact).
  //   wait        -- true: resolve only once the human decides (approved with
  //                  the executor's result, or blocked), however long that
  //                  takes. Default: true inside a chat turn (withOrigin
  //                  {sessionId}), so a reply carries on after the user
  //                  answers; false everywhere else (background jobs get the
  //                  immediate pending and resume later).
  async function requestApproval(
    actionType,
    { summary, payload, scanText, grantKey, forceReview = false, details, wait, signal, requestId, recordDenial } = {},
  ) {
    if (!actionType) throw new Error("actionType is required");
    const key = grantKey || actionType;

    // #1154: a remembered "never" doesn't ask again.
    if (isNever(key) || (key.startsWith("tool:") && isNever(actionType))) {
      return { status: "blocked", actionType, never: true, reason: "you said never for this" };
    }

    if (!forceReview && isGranted(key)) {
      const result = await runExecutor(actionType, payload);
      return { status: "approved", actionType, result };
    }

    // Issue #384: stop asking rather than prompting a fourth time. Reported,
    // not thrown -- the caller should be able to tell the model it was
    // refused and why, which is more useful than an exception it will
    // interpret as a transient failure and retry.
    if (denialCount(actionType) >= maxConsecutiveDenials) {
      return {
        status: "blocked",
        actionType,
        deniedCount: denialCount(actionType),
        reason: `denied ${denialCount(actionType)} times in a row; not asking again until this is reset`,
      };
    }

    const flags = contentScanEnabled ? scanContent(scanText ?? JSON.stringify(payload)) : [];

    // Issue #284: Guardian pre-check. Deliberately skipped when the
    // deterministic content scan already flagged something -- that scan
    // exists specifically to catch shell-exec/filesystem-write/credential
    // patterns, and a model's own risk judgment shouldn't be able to
    // override a hit on those. Any Guardian failure (exception, unclear
    // verdict) falls straight through to the normal pending path below.
    // #688: set when Guardian judged this and didn't clear it, so a caller
    // can tell "Guardian said not safe" from a clean content scan (flags
    // are empty either way).
    let guardian = null;
    if (guardianEnabled && guardianPreCheck && !flags.length && !forceReview) {
      let verdict = null;
      try {
        verdict = await guardianPreCheck(actionType, { summary, payload, scanText });
      } catch (e) {
        // fall through to the human queue -- a Guardian failure must never
        // block the request or silently auto-approve it
        verdict = null;
      }
      if (verdict && verdict.safe) {
        // Not caught here, deliberately -- if the executor itself throws,
        // that's a real failure that should propagate exactly like it
        // already does on the isAlwaysAllowed path above, rather than
        // silently falling to the pending queue and risking the executor
        // running a second time once a human later approves it.
        const result = await runExecutor(actionType, payload);
        guardianAuditLog.append({
          name: actionType,
          args: payload,
          ok: true,
          guardianCleared: true,
          summary: summary || "",
        });
        return { status: "approved", actionType, result, guardianCleared: true };
      }
      guardian = { safe: false, reason: (verdict && verdict.reason) || "" };
    }

    const id = requestId ?? makeId();
    if (pending.has(id)) throw new Error("an approval with this ID is already pending");
    if (recordDenial) denialRecorders.set(id, recordDenial);
    pending.set(id, {
      id,
      actionType,
      summary: summary || "",
      payload,
      flags,
      createdAt: now(),
      ...(origin.getStore()?.sessionId ? { sessionId: origin.getStore().sessionId } : {}),
      ...(grantKey ? { grantKey } : {}),
      ...(forceReview ? { forceReview: true } : {}),
      ...(details ? { details } : {}),
    });
    const pendingOutcome = {
      status: "pending",
      requestId: id,
      summary: summary || "",
      flags,
      ...(guardian ? { guardian } : {}),
    };
    if (!(wait ?? Boolean(origin.getStore()?.sessionId))) return pendingOutcome;
    return new Promise(resolve => {
      const withdraw = () => {
        pending.delete(id);
        settleWaiter(id, { status: "blocked", requestId: id, reason: "withdrawn" });
      };
      waiters.set(id, outcome => {
        signal?.removeEventListener("abort", withdraw);
        resolve(outcome);
      });
      if (signal?.aborted) withdraw();
      else signal?.addEventListener("abort", withdraw, { once: true });
    });
  }

  function listPending() {
    return [...pending.values()];
  }

  function dismissPending(requestId) {
    const entry = pending.get(requestId);
    if (!entry) return false;
    pending.delete(requestId);
    denialRecorders.delete(requestId);
    settleWaiter(requestId, { status: "blocked", requestId, actionType: entry.actionType, reason: "the task stopped" });
    return true;
  }

  // decision: "allow-once" | "allow-session" | "always-allow" | "deny" |
  // "never" (#1154: a deny that's remembered for its grant key)
  //
  // #475 review: this is the only place a human's actual decision on a
  // pending request is known -- wrapWithToolCallLog (server.js) only ever
  // sees requestApproval's immediate {status:"pending"} return, never what
  // happens later here. Logged to the same guardianAuditLog the
  // guardian-cleared auto-approve path already uses, so "who decided what"
  // is durable for every action type this gate covers, not only guardian's.
  async function decide(requestId, decision) {
    const entry = pending.get(requestId);
    if (!entry || decidingDurable.has(requestId)) return null;
    if (entry.actionType === "local-agent-interaction" && !["allow-once", "deny"].includes(decision))
      throw new Error("Local agent actions require a one-time decision");

    if (decision === "deny" || decision === "never") {
      denialRecorders.get(requestId)?.(decision);
      denialRecorders.delete(requestId);
      pending.delete(requestId);
      if (decision === "never") {
        const key = entry.grantKey || entry.actionType;
        const never = readJson(neverPath, []);
        if (!never.includes(key)) writeJson(neverPath, [...never, key]);
        forgetFrom(alwaysAllowPath, key);
        sessionGrants.delete(key);
      }
      const deniedCount = denialCount(entry.actionType) + 1;
      denialCounts.set(entry.actionType, deniedCount);
      guardianAuditLog.append({
        name: entry.actionType,
        args: entry.payload,
        ok: false,
        decision,
        summary: entry.summary,
      });
      if (onDeny) onDeny(entry.actionType);
      settleWaiter(requestId, {
        status: "blocked",
        requestId,
        actionType: entry.actionType,
        denied: true,
        ...(decision === "never" ? { never: true } : {}),
        reason: decision === "never" ? "you said never for this" : "the user said no",
      });
      return { status: "denied", requestId, actionType: entry.actionType, deniedCount };
    }
    if (!["allow-once", "allow-session", "always-allow"].includes(decision)) {
      throw new Error(`unknown decision: ${decision}`);
    }
    // Issue #669: a forceReview request runs once whatever was clicked --
    // granting it would let the next destructive call skip the review.
    const key = entry.grantKey || entry.actionType;
    if (!entry.forceReview) {
      if (decision === "always-allow") persistAlwaysAllow(key);
      else if (decision === "allow-session") sessionGrants.add(key);
    }

    // Only removed from `pending` once the executor actually succeeds --
    // if it throws, the entry stays retrievable instead of being silently
    // lost (a thrown skill-write executor would otherwise strand the
    // approved request nowhere: not pending, not written).
    let result;
    try {
      if (denialRecorders.has(requestId)) decidingDurable.add(requestId);
      result = await runExecutor(entry.actionType, entry.payload);
    } catch (e) {
      guardianAuditLog.append({
        name: entry.actionType,
        args: entry.payload,
        ok: false,
        decision,
        summary: entry.summary,
        error: e?.message || String(e),
      });
      throw e;
    } finally {
      decidingDurable.delete(requestId);
    }
    pending.delete(requestId);
    denialRecorders.delete(requestId);
    // Approving breaks the streak: the run is what the counter was watching
    // for, so it is no longer consecutive.
    denialCounts.delete(entry.actionType);
    guardianAuditLog.append({
      name: entry.actionType,
      args: entry.payload,
      ok: true,
      decision,
      summary: entry.summary,
    });
    const approved = { status: "approved", requestId, actionType: entry.actionType, result };
    settleWaiter(requestId, approved);
    return approved;
  }

  return {
    registerExecutor,
    requestApproval,
    withOrigin,
    listPending,
    // Withdrawal is not a user denial. Match both the gate ID and original
    // payload identity so a stale owner cannot cancel a replacement.
    withdraw(requestId, payload) {
      const entry = pending.get(requestId);
      if (!entry || !payload || entry.payload !== payload) return false;
      pending.delete(requestId);
      settleWaiter(requestId, { status: "blocked", requestId, reason: "withdrawn" });
      return true;
    },
    dismissPending,
    decide,
    denialCount,
    resetDenials,
    isAlwaysAllowed,
    isGranted,
    clearSessionGrants,
    listRemembered,
    forget,
    getToolApprovalMode,
    setToolApprovalMode,
    getGitApprovalModes,
    setGitApprovalMode,
    guardianAuditLog,
  };
}

module.exports = { createApprovalGate, scanContent };
