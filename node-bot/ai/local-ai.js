const fs = require("node:fs");
const path = require("node:path");
const { completionUrl } = require("./remote-chat");

const DEFAULT_LLAMA_MODEL = "Qwen/Qwen2.5-0.5B-Instruct-GGUF:Q4_K_M";
const LLAMA_MODEL_PROFILES = {
  // #666: fallbackProfile is what a chat turn answers with when this
  // profile's model won't come up (see llama-server-runtime's
  // waitForServer). Optional; skipped when it resolves to the same file.
  default: {
    label: "Default chat",
    fallbackProfile: "fast",
    names: [
      "Qwen3-4B-Q4_K_M.gguf",
      "qwen2.5-1.5b-instruct-q4_k_m.gguf",
      "Qwen3-8B-Q4_K_M.gguf",
    ],
  },
  fast: {
    label: "Fast fallback",
    names: [
      "Qwen3-1.7B-Q8_0.gguf",
      "qwen2.5-1.5b-instruct-q4_k_m.gguf",
      "Qwen3-4B-Q4_K_M.gguf",
      "Qwen3-8B-Q4_K_M.gguf",
    ],
  },
  quality: {
    label: "Quality fallback",
    fallbackProfile: "default",
    names: [
      "Qwen3.5-9B-heretic-v2-Q4_K_M.gguf",
      "Qwen3.5-9B-Q4_K_M.gguf",
      "Qwen3-14B-Q4_K_M.gguf",
      "Qwen3-8B-Q4_K_M.gguf",
      "Qwen3-4B-Q4_K_M.gguf",
      "qwen2.5-1.5b-instruct-q4_k_m.gguf",
    ],
  },
  coding: {
    label: "Coding",
    fallbackProfile: "default",
    names: [
      // #1343: dedicated 14B engineering engine
      "qwen2.5-coder-14b-instruct-q4_k_m-qwen-official.gguf",
      "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf",
      "qwen2.5-coder-14b-instruct-q4_k_m.gguf",
      // Custom imatrix calibrated on Mana's own codebase + the user's other
      // real projects (Python/TS-React/SQL/C++) plus real git diffs -- see
      // tools/quantize-work/comparison for the side-by-side that motivated
      // swapping this in over the plain community quant.
      "qwen2.5-coder-7b-instruct-mana-imat-Q4_K_M.gguf",
      "qwen2.5-coder-7b-instruct-q4_k_m.gguf",
      "Qwen2.5-Coder-7B-Instruct-Q4_K_M.gguf",
      "Qwen3-4B-Q4_K_M.gguf",
      "qwen2.5-1.5b-instruct-q4_k_m.gguf",
      "Qwen3-8B-Q4_K_M.gguf",
    ],
  },
  // Idle-triggered background memory review (server.js's
  // runBackgroundReviewer) doesn't need the same model quality as a live
  // reply, and during genuine idle time nothing else needs the main brain
  // model anyway -- so it prefers the smallest model available, same list
  // as "fast" but named for its
  // own purpose (a low-RAM main-brain choice and a background-only choice
  // are different concerns even when they happen to pick the same model).
  background: {
    label: "Background review (small/cheap)",
    names: [
      "Qwen3-1.7B-Q8_0.gguf",
      "qwen2.5-1.5b-instruct-q4_k_m.gguf",
      "Qwen3-4B-Q4_K_M.gguf",
      "Qwen3-8B-Q4_K_M.gguf",
    ],
  },
};

// Loopback + RFC1918/link-local ranges: a server Mana can only reach on
// this machine or LAN, as opposed to genuinely public internet.
function isLocalOrPrivateHost(hostname) {
  if (!hostname) return false;
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") {
    return true;
  }
  return (
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^169\.254\./.test(host)
  );
}

// MANA_ALLOW_REMOTE_AI exists to require deliberate opt-in before Mana can
// send conversation text to a genuinely external service -- accidental
// spend or data leakage to a paid third-party API. A self-hosted
// OpenAI-compatible server (Ollama, LM Studio, vLLM,
// text-generation-webui, llama-server itself, etc.) running on this
// machine or LAN isn't what that gate is protecting against, so it's
// exempt from both the opt-in flag and the API-key requirement -- many
// such servers don't need auth at all.
function shouldUseRemoteAi({
  apiKey = process.env.OPENAI_API_KEY || null,
  allowRemoteAi = process.env.MANA_ALLOW_REMOTE_AI || "",
  baseUrl = process.env.OPENAI_BASE_URL || "https://api.openai.com",
} = {}) {
  let hostname = null;
  try {
    hostname = new URL(baseUrl).hostname;
  } catch (e) {
    // Malformed URL: fall through to the explicit-consent path below.
  }
  if (isLocalOrPrivateHost(hostname)) {
    return true;
  }
  return Boolean(apiKey && allowRemoteAi === "1");
}

function openAiBrainApiKey(override, env = process.env) {
  // null is an explicit unauthenticated connection. An unset key may inherit
  // the environment credential only when both URLs reach the same endpoint.
  if (override?.apiKey === null) return null;
  if (override?.apiKey) return override.apiKey;
  if (override?.baseUrl) {
    try {
      const configuredUrl = completionUrl(env.OPENAI_BASE_URL || "https://api.openai.com");
      if (completionUrl(override.baseUrl).href !== configuredUrl.href) return null;
    } catch {
      return null;
    }
  }
  return env.OPENAI_API_KEY || null;
}

function getKnownLlamaModelProfiles() {
  return Object.keys(LLAMA_MODEL_PROFILES);
}

function isKnownLlamaModelProfile(profile) {
  if (typeof profile !== "string") {
    return false;
  }
  return Boolean(LLAMA_MODEL_PROFILES[profile.trim().toLowerCase()]);
}

function normalizeLlamaModelProfile(profile) {
  const normalized = String(profile || "default")
    .trim()
    .toLowerCase();
  return LLAMA_MODEL_PROFILES[normalized] ? normalized : "default";
}

function hasExplicitLlamaModelProfile(profile) {
  if (typeof profile !== "string") {
    return false;
  }
  const normalized = profile.trim().toLowerCase();
  return Boolean(normalized && LLAMA_MODEL_PROFILES[normalized]);
}

function pickPreferredLlamaModel({
  explicitModel = "",
  localGgufs = [],
  defaultModel = DEFAULT_LLAMA_MODEL,
  profile = "default",
} = {}) {
  const normalizedProfile = normalizeLlamaModelProfile(profile);
  if (explicitModel && normalizedProfile === "default") {
    return explicitModel;
  }

  const modelProfile = LLAMA_MODEL_PROFILES[normalizedProfile];
  for (const preferredName of modelProfile.names) {
    const match = localGgufs.find(
      (fullPath) =>
        path.basename(fullPath).toLowerCase() === preferredName.toLowerCase(),
    );
    if (match) {
      return match;
    }
  }

  return modelProfile.defaultModel || localGgufs[0] || defaultModel;
}

function collectFilesRecursively(rootDir, predicate) {
  if (!rootDir || !fs.existsSync(rootDir)) {
    return [];
  }

  const matches = [];
  const pending = [rootDir];
  while (pending.length) {
    const currentDir = pending.pop();
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        pending.push(fullPath);
        continue;
      }
      if (predicate(fullPath)) {
        matches.push(fullPath);
      }
    }
  }

  return matches;
}

function findPreferredLlamaModel({
  explicitModel = process.env.LLAMA_MODEL || "",
  searchDir = path.join(__dirname, "..", "..", "tools", "llama"),
  profile = "default",
  localGgufs,
} = {}) {
  // DEBUG: log localGgufs for failing unit test investigation
  // console.log("DEBUG findPreferredLlamaModel localGgufs:", localGgufs);
  const modelFiles =
    Array.isArray(localGgufs) && localGgufs.length > 0
      ? localGgufs
      : collectFilesRecursively(searchDir, (fullPath) =>
          fullPath.toLowerCase().endsWith(".gguf"),
        );
  const explicitForPick =
    Array.isArray(localGgufs) && localGgufs.length > 0 ? "" : explicitModel;
  return pickPreferredLlamaModel({
    explicitModel: explicitForPick,
    localGgufs: modelFiles,
    profile,
  });
}

function selectLlamaModelProfileForPrompt(prompt, explicitProfile = "") {
  if (hasExplicitLlamaModelProfile(explicitProfile)) {
    return normalizeLlamaModelProfile(explicitProfile);
  }

  const text = String(prompt || "").toLowerCase();
  if (
    /\b(coding|code|programming|debug|debugging|refactor|javascript|typescript|python|powershell|node\.?js|react|next\.?js|css|html|git|stack trace|unit test|npm test)\b/.test(
      text,
    )
  ) {
    return "coding";
  }

  if (
    /\b(quality mode|better answer|deeper answer|use 8b|8b mode)\b/.test(text)
  ) {
    return "quality";
  }

  return "default";
}

// Issue #675 (c): a one-turn "think harder" request, next to the "better
// answer" routing above. Only the wording decides; the profile stays as picked.
function wantsThinkHarder(prompt) {
  return /\bthink (harder|carefully|it through)\b/.test(String(prompt || "").toLowerCase());
}

// Wave 1B #49: Muse Ember Intelligence-per-Dollar Routing.
function scoreTaskComplexity({ text = "", mode = "everyday", toolCount = 0, estimatedTokens = 0, isGaming = false } = {}) {
  let score = 0.2;
  const s = String(text || "");
  if (mode === "coding" || mode === "developer") score += 0.3;
  if (/\b(architect|refactor|migrate|multi-file|debug|race condition|proof|theorem|benchmark)\b/i.test(s)) score += 0.25;
  if (toolCount >= 4) score += 0.15;
  if (estimatedTokens >= 8000) score += 0.15;
  if (s.length < 80 && !/\b(code|fix|bug|error|test)\b/i.test(s)) score -= 0.1;
  return {
    score: Math.max(0, Math.min(1, Math.round(score * 100) / 100)),
    isGaming: Boolean(isGaming),
  };
}

function selectCostOptimalTier({
  complexity = 0.3,
  spendingSummary = null,
  dailyBudgetUsd = 2.0,
  localOnly = true,
  isGaming = false,
  localFailed = false,
  availableModels = {},
} = {}) {
  const score = typeof complexity === "number" ? complexity : Number(complexity?.score ?? 0.3);
  if (isGaming) {
    return {
      tier: "local:gaming-4b",
      model: availableModels.gaming || "Qwen3.5-4B-IQ4_XS.gguf",
      costUsdPer1M: 0,
      reason: "state3_gaming_guard",
    };
  }
  if (score < 0.5 || localOnly || (!localFailed && score < 0.85)) {
    const useCoder = score >= 0.5 && (availableModels.coder || true);
    return useCoder
      ? {
          tier: "local:coder-14b",
          model: availableModels.coder || "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf",
          costUsdPer1M: 0,
          reason: localOnly ? "local_only_coding" : "free_local_coder",
        }
      : {
          tier: "local:resident-9b",
          model: availableModels.resident || "Qwen3.5-9B-heretic-v2-Q4_K_M.gguf",
          costUsdPer1M: 0,
          reason: "free_local_resident",
        };
  }

  const spentToday = Number(spendingSummary?.today?.usd ?? 0);
  const remaining = Math.max(0, Number(dailyBudgetUsd) - spentToday);
  if (remaining <= 0.01) {
    return {
      tier: "local:coder-14b",
      model: availableModels.coder || "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf",
      costUsdPer1M: 0,
      reason: "daily_budget_exhausted",
    };
  }
  if (!localFailed || score < 0.9 || remaining < 0.25) {
    return {
      tier: "remote:deepseek-flash",
      model: "deepseek-flash",
      costUsdPer1M: 0.15,
      reason: "cheapest_frontier_escalation",
    };
  }
  return {
    tier: "remote:deepseek-v4-pro",
    model: "deepseek-v4-pro",
    costUsdPer1M: 0.66,
    reason: "frontier_pro_escalation",
  };
}

module.exports = {
  DEFAULT_LLAMA_MODEL,
  LLAMA_MODEL_PROFILES,
  collectFilesRecursively,
  findPreferredLlamaModel,
  getKnownLlamaModelProfiles,
  isKnownLlamaModelProfile,
  isLocalOrPrivateHost,
  normalizeLlamaModelProfile,
  openAiBrainApiKey,
  pickPreferredLlamaModel,
  scoreTaskComplexity,
  selectCostOptimalTier,
  selectLlamaModelProfileForPrompt,
  shouldUseRemoteAi,
  wantsThinkHarder,
};
