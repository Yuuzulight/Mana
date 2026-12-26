// Issue #267: one generic composer instead of hand-rolling a
// buildToolPolicyWithX per tool source (mcp-client-registry.js's
// buildToolPolicyWithMcp, and ai/memory-tool-source.js's/
// ai/session-search-tool-source.js's/ai/skill-tool-source.js's/
// plugins/browser-automation/browser-automation-tool-source.js's own
// buildToolPolicyWithX, all four structurally identical apart from name).
//
// A "tool source" is anything shaped:
//   { listToolSchemas(): Array | Promise<Array>,
//     isKnownToolName(name): boolean,
//     executeTool(name, args): Promise<string> }
// -- exactly what every existing tool-source module already returns from
// its create*ToolSource() factory, plus isKnownToolName as an alias for
// whichever prefix-check function that module already exported separately
// (isMemoryToolName, isSkillToolName, isSessionSearchToolName,
// isBrowserAutomationToolName, isMcpToolName). Those individual exports and
// their own buildToolPolicyWithX functions are left in place, unchanged --
// this doesn't force every existing test file to be rewritten, it just
// gives server.js's actual composition chain (the thing the issue is
// about) one call instead of five hand-rolled ones, and gives the next
// tool source somewhere to plug in without writing a sixth.
async function buildToolPolicy(basePolicy, toolSources) {
  const sources = toolSources || [];
  let tools = [...basePolicy.tools];
  for (const source of sources) {
    tools = tools.concat(await source.listToolSchemas());
  }
  return {
    tools,
    isKnownTool: (name) =>
      basePolicy.isKnownTool(name) || sources.some((source) => source.isKnownToolName(name)),
    executeTool: async (name, args) => {
      const source = sources.find((source) => source.isKnownToolName(name));
      if (source) return source.executeTool(name, args);
      return basePolicy.executeTool(name, args);
    },
  };
}

const TOOLS_SEARCH_NAME = "tools__search";

const DEFAULT_CORE_TOOL_NAMES = new Set([
  "memory__remember",
  "memory__recall",
  "relationship__note",
  "session_search__query",
  "expression__set",
  "task_steps__update",
  "task_steps__show_task",
  "deep_thinking__set",
  "capabilities__inventory",
  TOOLS_SEARCH_NAME,
]);

const DEFAULT_CORE_PREFIXES = ["session_goal__"];

// Deterministic <1ms keyword intent map so obvious domain asks surface their
// deferred schemas on turn 1 without extra LLM round-trips or cache churn on
// general/casual turns.
const DOMAIN_INTENT_RULES = [
  { prefix: "coding__", pattern: /\b(code|coding|edit|diff|patch|refactor|unit test|run tests|bug|fix|workspace)\b/i },
  { prefix: "email__", pattern: /\b(email|gmail|inbox|mail|unread|thread)\b/i },
  { prefix: "calendar__", pattern: /\b(calendar|schedule|meeting|appointment|event|agenda)\b/i },
  { prefix: "reminder__", pattern: /\b(remind|reminder|alarm|timer)\b/i },
  { prefix: "desktop__", pattern: /\b(volume|mute|audio|speaker|headphone|launch|open app|window|desktop|move file|folder)\b/i },
  { prefix: "computer_use__", pattern: /\b(window|windows|click|type|keyboard|desktop|hotkey|snapshot|uia|capture|toggle|select|scroll)\b/i },
  { prefix: "desktop_control__", pattern: /\b(click|type|cursor|mouse|keyboard|screen|press|drag|scroll|operate|control app)\b/i },
  { prefix: "browser__", pattern: /\b(browser|webpage|website|url|http|click|navigate|tab|scrape|search the web)\b/i },
  { prefix: "git__", pattern: /\b(git|github|branch|commit|pull request|pr\b|diff|merge)\b/i },
  { prefix: "github__", pattern: /\b(github|issue|pull request|pr\b)\b/i },
  { prefix: "analysis__", pattern: /\b(python|plot|chart|graph|csv|spreadsheet|dataframe|analyze data|compute|calculate|calculation|mean|average|median|stats|statistics|formula|math)\b/i },
  { prefix: "files__", pattern: /\b(create file|export|write file|generate pdf|docx)\b/i },
  { prefix: "snapshot__", pattern: /\b(snapshot|rollback|restore point|undo edit)\b/i },
  { prefix: "vision__", pattern: /\b(screen|screenshot|see my|camera|look at)\b/i },
  { prefix: "speech__", pattern: /\b(pronounc|whisper|mishear|vocabulary|speech)\b/i },
  { prefix: "skill__", pattern: /\b(skill|workflow|macro)\b/i },
  { prefix: "proactive__", pattern: /\b(quiet hours|snooze|don't bring this up|proactive)\b/i },
  { prefix: "relationship__", pattern: /\b(milestone|anniversary|relationship note)\b/i },
  { prefix: "deep_thinking__", pattern: /\b(think harder|take your time|deep thinking|be extra careful)\b/i },
  { prefix: "self_work__", pattern: /\b(work on #|self-work|self work)\b/i },
  { prefix: "mana_update__", pattern: /\b(try your pr|back to main|update to main)\b/i },
  { prefix: "spending__", pattern: /\b(spent|spending|cost|budget|api usage)\b/i },
];

function scoreToolMatch(schema, tokens) {
  const fn = schema?.function || {};
  const name = String(fn.name || "").toLowerCase();
  const desc = String(fn.description || "").toLowerCase();
  let score = 0;
  for (const tok of tokens) {
    if (name.includes(tok)) score += 3;
    if (desc.includes(tok)) score += 1;
  }
  return score;
}

// #28 Anthropic Dynamic Tool Search & Deferred Loading:
// Loads only core tools (+ intent-matched domain tools) into `policy.tools`,
// keeping all remaining domain tools in a searchable lazy catalog. Calling
// `tools__search` activates matched schemas into `policy.tools` for subsequent
// rounds in the same reply, while `isKnownTool` & `executeTool` still resolve
// every registered tool seamlessly.
async function buildDeferredToolPolicy(
  basePolicy,
  toolSources,
  {
    coreToolNames = DEFAULT_CORE_TOOL_NAMES,
    corePrefixes = DEFAULT_CORE_PREFIXES,
    queryText = "",
    maxDeferredLoaded = 8,
    enabled = true,
  } = {},
) {
  const full = await buildToolPolicy(basePolicy, toolSources);
  if (!enabled) return full;

  const isCore = (name) =>
    coreToolNames.has(name) || corePrefixes.some((p) => String(name || "").startsWith(p));

  const catalogByName = new Map();
  const activeTools = [];
  const activeNames = new Set();

  const activate = (schema) => {
    const name = schema?.function?.name;
    if (!name || activeNames.has(name)) return false;
    activeNames.add(name);
    activeTools.push(schema);
    return true;
  };

  for (const schema of full.tools) {
    const name = schema?.function?.name;
    if (!name) continue;
    catalogByName.set(name, schema);
    if (isCore(name)) activate(schema);
  }

  // Deterministic keyword intent pre-activation for turn 1
  if (queryText) {
    const matchedPrefixes = DOMAIN_INTENT_RULES
      .filter((r) => r.pattern.test(String(queryText)))
      .map((r) => r.prefix);
    if (matchedPrefixes.length) {
      let added = 0;
      for (const schema of full.tools) {
        if (added >= maxDeferredLoaded) break;
        const name = schema?.function?.name || "";
        if (matchedPrefixes.some((p) => name.startsWith(p)) && activate(schema)) {
          added += 1;
        }
      }
    }
  }

  const deferredCount = Math.max(0, catalogByName.size - activeNames.size);
  const searchSchema = {
    type: "function",
    function: {
      name: TOOLS_SEARCH_NAME,
      description: `Search and load ${deferredCount} deferred specialized tools (email, calendar, desktop, browser, git, python analysis, snapshots, vision, reminders, etc.) on demand by keyword or domain.`,
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Keywords or capability to search for, e.g. 'calendar', 'git branch', 'volume'." },
          limit: { type: "integer", description: "Max tools to load (default 5, max 10)." },
        },
        required: ["query"],
      },
    },
  };
  if (deferredCount > 0) activate(searchSchema);

  return {
    tools: activeTools,
    deferredCatalogSize: catalogByName.size,
    deferredCount,
    isKnownTool: (name) => name === TOOLS_SEARCH_NAME || full.isKnownTool(name),
    executeTool: async (name, args) => {
      if (name === TOOLS_SEARCH_NAME) {
        const q = String(args?.query || "").trim().toLowerCase();
        const limit = Math.max(1, Math.min(10, Number(args?.limit) || 5));
        const tokens = q.split(/[\s,._:/-]+/).filter((t) => t.length >= 2);
        const candidates = [];
        for (const [toolName, schema] of catalogByName.entries()) {
          const score = tokens.length ? scoreToolMatch(schema, tokens) : 1;
          if (score > 0) candidates.push({ toolName, schema, score });
        }
        candidates.sort((a, b) => b.score - a.score || a.toolName.localeCompare(b.toolName));
        const picked = candidates.slice(0, limit);
        const newlyActivated = [];
        for (const item of picked) {
          if (activate(item.schema)) newlyActivated.push(item.toolName);
        }
        return JSON.stringify({
          ok: true,
          query: q,
          matched: picked.map((p) => ({ name: p.toolName, description: p.schema.function?.description || "" })),
          newlyActivated,
          activeToolCount: activeTools.length,
        });
      }
      return full.executeTool(name, args);
    },
  };
}

module.exports = {
  buildToolPolicy,
  buildDeferredToolPolicy,
  TOOLS_SEARCH_NAME,
  DEFAULT_CORE_TOOL_NAMES,
  DEFAULT_CORE_PREFIXES,
};
