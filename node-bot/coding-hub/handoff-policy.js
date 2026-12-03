const DEFAULT_LOCAL_AGENT = "local";
const DEFAULT_CLOUD_AGENT = "claude-code";
const MANY_FILES_THRESHOLD = 5;
const LONG_GOAL_CHAR_THRESHOLD = 300;
const LONG_GOAL_WORD_THRESHOLD = 50;
const LOCAL_FAILURE_HANDOFF_THRESHOLD = 2;

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseExplicitAgentRequest(task, availableAgentIds = ["local", "claude-code", "codex"]) {
  const text = String(task || "").trim();
  if (!text) return null;

  const normalizedIds = new Set(
    (availableAgentIds || []).map((id) => String(id || "").trim().toLowerCase()).filter(Boolean),
  );

  if (
    normalizedIds.has("codex") &&
    (/\b(?:have|let|use|ask|with|via|run|delegate(?:\s+to)?|hand(?:\s+it)?(?:\s+off)?\s+to)\s+codex\b/i.test(text) ||
      /\bcodex\s+(?:do|handle|fix|write|implement|refactor|build)\b/i.test(text) ||
      /^codex\s*:/i.test(text))
  ) {
    return { agentId: "codex", source: "explicit_prompt" };
  }

  if (
    normalizedIds.has("claude-code") &&
    (/\b(?:have|let|use|ask|with|via|run|delegate(?:\s+to)?|hand(?:\s+it)?(?:\s+off)?\s+to)\s+claude(?:\s*code)?\b/i.test(
      text,
    ) ||
      /\bclaude(?:\s*code)?\s+(?:do|handle|fix|write|implement|refactor|build)\b/i.test(text) ||
      /^claude(?:-code)?\s*:/i.test(text))
  ) {
    return { agentId: "claude-code", source: "explicit_prompt" };
  }

  if (
    normalizedIds.has("local") &&
    /\b(?:have|let|use|with|via)\s+(?:mana|local(?:\s+agent)?)\b/i.test(text)
  ) {
    return { agentId: "local", source: "explicit_prompt" };
  }

  for (const id of normalizedIds) {
    if (id === "local" || id === "claude-code" || id === "codex") continue;
    const escaped = escapeRegex(id);
    const pattern = new RegExp(
      `\\b(?:have|let|use|ask|with|via|delegate(?:\\s+to)?|hand(?:\\s+it)?(?:\\s+off)?\\s+to)\\s+${escaped}\\b`,
      "i",
    );
    if (pattern.test(text)) {
      return { agentId: id, source: "explicit_prompt" };
    }
  }

  return null;
}

function evaluateHandoffHeuristics({
  task = "",
  filesCount,
  targetFiles,
  failingTests = false,
  localFailureCount = 0,
  preferredCloudAgent = DEFAULT_CLOUD_AGENT,
  preferredCloudAgentName,
} = {}) {
  const text = String(task || "").trim();
  const reasons = [];

  const effectiveFileCount = Number.isFinite(Number(filesCount))
    ? Number(filesCount)
    : Array.isArray(targetFiles)
      ? targetFiles.length
      : 0;

  if (
    effectiveFileCount >= MANY_FILES_THRESHOLD ||
    /\b(?:many|multiple|several|all|\d{2,})\s+files\b/i.test(text) ||
    /\bacross\s+(?:the\s+)?(?:repo|repository|codebase|modules|files)\b/i.test(text)
  ) {
    reasons.push("many_files");
  }

  if (
    Boolean(failingTests) ||
    /\bfailing\s+tests?\b|\btests?\s+(?:are\s+)?failing\b|\bfix\s+(?:all\s+)?(?:the\s+)?tests?\b/i.test(
      text,
    )
  ) {
    reasons.push("failing_tests");
  }

  if (/\brefactor(?:ing|ed)?\b|\brearchitect\b|\brewrite\b/i.test(text)) {
    reasons.push("refactor");
  }

  const wordCount = text ? text.split(/\s+/).length : 0;
  if (text.length >= LONG_GOAL_CHAR_THRESHOLD || wordCount >= LONG_GOAL_WORD_THRESHOLD) {
    reasons.push("long_goal");
  }

  const failures = Number(localFailureCount || 0);
  if (failures >= LOCAL_FAILURE_HANDOFF_THRESHOLD) {
    reasons.push("repeated_local_failures");
  }

  if (!reasons.length) {
    return {
      shouldSuggest: false,
      reasons: [],
      suggestedAgent: null,
      message: null,
    };
  }

  const agentLabel =
    preferredCloudAgentName ||
    (preferredCloudAgent === "codex"
      ? "Codex"
      : preferredCloudAgent === "claude-code"
        ? "Claude Code"
        : preferredCloudAgent);

  const message = reasons.includes("repeated_local_failures")
    ? `Mana's local agent failed ${failures} times on this - want me to hand it to ${agentLabel}?`
    : `This looks big - want me to hand it to ${agentLabel}?`;

  return {
    shouldSuggest: true,
    reasons,
    suggestedAgent: preferredCloudAgent,
    message,
  };
}

function pickSuggestedCloudAgent(adapters = [], projectPreference = null) {
  const cloudAdapters = adapters.filter((a) => a.kind === "cloud");
  if (!cloudAdapters.length) return null;

  if (projectPreference?.preferredAgent) {
    const pref = cloudAdapters.find((a) => a.id === projectPreference.preferredAgent);
    if (pref) return pref;
  }
  const availableCloud = cloudAdapters.find((a) => a.available !== false);
  return availableCloud || cloudAdapters.find((a) => a.id === DEFAULT_CLOUD_AGENT) || cloudAdapters[0];
}

function selectAgentAndConsent({
  task = "",
  requestedAgent = null,
  projectPreference = null,
  adapters = [],
  approvedCloud = false,
  heuristicsInput = {},
} = {}) {
  const adapterMap = new Map(adapters.map((a) => [a.id, a]));
  const explicitRequested =
    typeof requestedAgent === "string" ? requestedAgent.trim().toLowerCase() : "";

  let agentId = DEFAULT_LOCAL_AGENT;
  let selectionSource = "default_local";

  if (explicitRequested) {
    agentId = explicitRequested;
    selectionSource = "explicit_param";
  } else {
    const parsed = parseExplicitAgentRequest(
      task,
      adapters.map((a) => a.id),
    );
    if (parsed) {
      agentId = parsed.agentId;
      selectionSource = parsed.source;
    } else if (projectPreference?.preferredAgent) {
      agentId = String(projectPreference.preferredAgent).trim().toLowerCase();
      selectionSource = "project_preference";
    }
  }

  const selectedAdapter = adapterMap.get(agentId);
  if (!selectedAdapter) {
    throw new Error(`Unknown coding agent: ${agentId}`);
  }

  const suggestedCloud = pickSuggestedCloudAgent(adapters, projectPreference);
  const handoffSuggestion =
    selectedAdapter.kind === "local" && suggestedCloud
      ? evaluateHandoffHeuristics({
          task,
          ...heuristicsInput,
          preferredCloudAgent: suggestedCloud.id,
          preferredCloudAgentName: suggestedCloud.name,
        })
      : { shouldSuggest: false, reasons: [], suggestedAgent: null, message: null };

  // Hard cloud-consent gate: cloud agents never start without explicit approval.
  if (selectedAdapter.kind === "cloud" && approvedCloud !== true) {
    return {
      agentId: selectedAdapter.id,
      agentName: selectedAdapter.name,
      kind: selectedAdapter.kind,
      selectionSource,
      status: "awaiting_cloud_approval",
      requiresCloudApproval: true,
      canExecute: false,
      reason: `Cloud agent "${selectedAdapter.name}" incurs usage cost and sends code off this PC. Explicit approval is required before starting.`,
      handoffSuggestion,
    };
  }

  return {
    agentId: selectedAdapter.id,
    agentName: selectedAdapter.name,
    kind: selectedAdapter.kind,
    selectionSource,
    status: "ready",
    requiresCloudApproval: false,
    canExecute: true,
    reason: null,
    handoffSuggestion,
  };
}

module.exports = {
  DEFAULT_LOCAL_AGENT,
  DEFAULT_CLOUD_AGENT,
  LOCAL_FAILURE_HANDOFF_THRESHOLD,
  parseExplicitAgentRequest,
  evaluateHandoffHeuristics,
  selectAgentAndConsent,
};
