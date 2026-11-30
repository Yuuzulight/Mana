const defaultFs = require("node:fs");
const path = require("node:path");
const { createOnDemandProcess } = require("../utils/on-demand-process");
const { GAMING_IDLE_MS } = require("../utils/gaming-watch");

// #884: the Python retriever (tools/retriever_service.py, the coding-mode
// fallback after tools/retriever-index) settles around 0.5 GB since #809
// moved its chunk metadata into SQLite, so it runs on demand again: a coding
// turn that reaches it starts it (utils/on-demand-process.js, like the
// embedder and Kokoro), and it stops after MANA_RETRIEVER_IDLE_MS (default
// 10 min; 2 min while gaming, and at once when a watched game starts --
// server.js). One already answering (the launcher's MANA_START_RETRIEVER=1,
// or started by hand) is used and never stopped. Only a loopback
// RETRIEVER_URL on the script's fixed port 9000 is managed, and only when a
// built index (index.ann + metadata.sqlite) exists.
//
// Measured 14-34 s to healthy (mostly importing torch; the slow end with
// other builds running), so the bound leaves room for a busy machine.
const STARTUP_TIMEOUT_MS = 2 * 60 * 1000;

function createRetrieverRuntime(options = {}) {
  const env = options.env || process.env;
  const fs = options.fs || defaultFs;
  const rootDir = options.rootDir || path.join(__dirname, "..", "..");
  const gaming = options.gaming || (() => false);
  const script = path.join(rootDir, "tools", "retriever_service.py");
  const storeDir = env.VECTOR_STORE_DIR || path.join(rootDir, "tools", "vector_store");
  // Without these the service never turns healthy (503 until the startup
  // timeout), so it isn't started at all.
  const required = [script, path.join(storeDir, "index.ann"), path.join(storeDir, "metadata.sqlite")];
  // Same interpreter choice as the native launcher's StartRetriever.
  const venvPython = path.join(rootDir, "venv", "Scripts", "python.exe");

  let url = null;
  try {
    url = new URL(env.RETRIEVER_URL || "http://127.0.0.1:9000");
  } catch (e) {}
  const managed =
    Boolean(url) &&
    ["127.0.0.1", "localhost"].includes(url.hostname) &&
    url.port === "9000" &&
    // Never spawn from test runs -- same guard as the reranker.
    !(env.NODE_ENV === "test" || env.NODE_TEST_CONTEXT);

  const service = createOnDemandProcess({
    resourceCoordinator: options.resourceCoordinator,
    resourceEstimate: () => ({ ramMb: 1024 }),
    name: "Python retriever",
    healthUrl: () => `${url.origin}/health`,
    command: () => ({
      bin: fs.existsSync(venvPython) ? venvPython : "python",
      args: ["-u", script],
      options: { cwd: rootDir },
    }),
    idleMs: () =>
      gaming()
        ? GAMING_IDLE_MS
        : Number(env.MANA_RETRIEVER_IDLE_MS === undefined ? 600000 : env.MANA_RETRIEVER_IDLE_MS),
    startupTimeoutMs: STARTUP_TIMEOUT_MS,
    spawn: options.spawn,
    fetch: options.fetch,
    sleep: options.sleep,
  });

  // Resolves once the retriever answers, or at once when it isn't managed
  // or there's no built index; rejects when it can't be started. Callers
  // fall back either way.
  async function ensure() {
    if (!managed || !required.every((file) => fs.existsSync(file))) return;
    await service.ensure();
    service.touch();
  }

  async function use(fn) {
    if (!managed || !required.every((file) => fs.existsSync(file))) return fn();
    return service.use(fn);
  }
  return { ensure, use, stop: service.stop };
}

// Wave 1C #51: Self-RAG Adaptive Retrieval Gate.
// Fast (<1 ms, zero GPU) pre-retrieval classifier that skips vector/reranker
// round-trips on casual banter, greetings, reactions, and short acks, while
// always retrieving on factual, memory, code, entity, or question queries.
const BANTER_RE = /^(?:(?:hi+|hey+|hello+|yo+|sup|morning|evening|good\s*(?:morning|night|evening)|gn|gm|o7|lol+|lmao+|haha+|hehe+|nice+|cool+|ok(?:ay)?|k|ty|thanks?(?:\s+you)?|np|aww+|oof+|rip|gg+|welp|brb|back|same|true|fair|mood|ikr|yay|ugh|hmm+|oh+|ah+|mhm+|yup|yep|nope)[!.,~?\s]*)+$/i;
const RETRIEVAL_TRIGGER_RE = /(\?|\b(?:remember|recall|last time|earlier|yesterday|before|what did|when did|where is|where are|who is|how does|how did|why does|why did|which file|explain|check|search|find|look up|architecture|config|function|class|module|error|bug|stack trace|spec|plan|issue|pr)\b|[\w./-]+\.(?:js|cjs|mjs|ts|tsx|cs|py|md|json|yaml|yml)\b|::|->|#\d+)/i;

function shouldRetrieve({ text = "", mode = "everyday", hasRecentContext = false } = {}) {
  const raw = String(text || "").trim();
  if (!raw) return { retrieve: false, confidence: 1.0, reason: "empty_input" };
  if (mode === "coding" || mode === "developer") {
    if (BANTER_RE.test(raw)) return { retrieve: false, confidence: 0.95, reason: "casual_banter_in_coding" };
    return { retrieve: true, confidence: 0.9, reason: "coding_mode" };
  }
  if (BANTER_RE.test(raw)) {
    return { retrieve: false, confidence: 0.97, reason: "casual_banter" };
  }
  if (RETRIEVAL_TRIGGER_RE.test(raw)) {
    return { retrieve: true, confidence: 0.94, reason: "factual_or_code_trigger" };
  }
  if (raw.length <= 24 && !hasRecentContext) {
    return { retrieve: false, confidence: 0.85, reason: "short_conversational_turn" };
  }
  return { retrieve: raw.split(/\s+/).length >= 6, confidence: 0.7, reason: raw.split(/\s+/).length >= 6 ? "substantive_query" : "brief_chat" };
}

module.exports = { createRetrieverRuntime, shouldRetrieve };
