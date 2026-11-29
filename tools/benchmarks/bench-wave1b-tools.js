"use strict";

// Wave 1B Benchmark: Deferred Tool Loading (#28) & Modular State Compaction (#38)
const { buildToolPolicy, buildDeferredToolPolicy } = require("../../node-bot/ai/tool-source");
const { compactToolResult } = require("../../node-bot/ai/tool-context-guard");

const { createMemoryToolSource } = require("../../node-bot/ai/memory-tool-source");
const { createSessionSearchToolSource } = require("../../node-bot/ai/session-search-tool-source");
const { createSkillToolSource } = require("../../node-bot/ai/skill-tool-source");
const { createExpressionToolSource } = require("../../node-bot/ai/expression-tool-source");
const { createCodingToolSource } = require("../../node-bot/ai/coding-tool-source");
const { createDeepThinkingToolSource } = require("../../node-bot/ai/deep-thinking-tool-source");
const { createInventoryToolSource } = require("../../node-bot/ai/capability-inventory");
const { createReminderToolSource } = require("../../node-bot/ai/reminder-tool-source");
const { createProactiveToolSource } = require("../../node-bot/ai/proactive-tool-source");
const { createSnapshotToolSource } = require("../../node-bot/ai/snapshot-tool-source");
const { createSpeechToolSource } = require("../../node-bot/ai/speech-tool-source");
const { createVisionToolSource } = require("../../node-bot/ai/vision-tool-source");
const { createDesktopToolSource } = require("../../node-bot/ai/desktop-tool-source");
const { createAnalysisToolSource } = require("../../node-bot/ai/analysis-tool-source");
const { createFileToolSource } = require("../../node-bot/ai/file-creation-tool-source");
const { createMailCalendarToolSource } = require("../../node-bot/ai/mail-calendar-tool-source");
const { createSessionGoalToolSource } = require("../../node-bot/ai/session-goal-tool-source");

const noop = () => {};
const mockGate = { registerExecutor: noop, requestApproval: async () => ({ status: "denied" }), getToolApprovalMode: () => "smart" };
const mockStore = { listFacts: () => [], rememberFact: noop, searchFacts: () => [], recall: () => [], list: () => [] };
const mockEditors = { getWorkspace: () => ({ path: process.cwd() }), createEditProposal: noop };
const basePolicy = { tools: [], isKnownTool: () => false, executeTool: async () => "{}" };

(async () => {
  const sources = [
    createMemoryToolSource({ acpMemoryStore: mockStore, sessionId: "s1", approvalGate: mockGate, userMessage: "hi" }),
    createSessionSearchToolSource({ acpMemoryStore: mockStore, sessionId: "s1" }),
    createSkillToolSource({ approvalGate: mockGate, skillsStore: { listSkills: () => [], list: () => [], create: noop } }),
    createExpressionToolSource(),
    createCodingToolSource({ editors: mockEditors, approvalGate: mockGate }),
    createDeepThinkingToolSource({ onSet: noop }),
    createInventoryToolSource({ tools: () => [], capabilities: () => [], health: () => ({}), mcpServers: () => [], modelStatus: () => ({}), approvalMode: () => "smart" }),
    createReminderToolSource({ getScheduler: () => null, sessionId: "s1" }),
    createProactiveToolSource({ proactive: { suppressTopic: noop, setQuietHours: noop } }),
    createSnapshotToolSource({ approvalGate: mockGate, snapshotStore: { list: () => [] } }),
    createSpeechToolSource({ speechVocabulary: { add: noop }, userMessage: "hi" }),
    createVisionToolSource({ getVisionStatus: () => ({}), runVisionReply: async () => "", visionCaptureBridge: { hasCamera: () => false } }),
    createDesktopToolSource({ bridge: { hasDesktop: () => true }, isGaming: () => false, voice: false, snapshotStore: { list: () => [] } }),
    createAnalysisToolSource({ env: process.env, userMessage: "hi" }),
    createFileToolSource({ env: process.env }),
    createMailCalendarToolSource({ store: { isConfigured: () => true, get: () => ({}) }, approvalGate: mockGate }),
    createSessionGoalToolSource(),
  ];

  const full = await buildToolPolicy(basePolicy, sources);
  const fullTokens = Math.ceil(JSON.stringify(full.tools).length / 4);

  const casual = await buildDeferredToolPolicy(basePolicy, sources, { queryText: "hey how was your day?", enabled: true });
  const casualTokens = Math.ceil(JSON.stringify(casual.tools).length / 4);
  const reductionPct = ((1 - casualTokens / fullTokens) * 100).toFixed(1);

  console.log("=== WAVE 1B-1 BENCHMARK ===");
  console.log(`[#28 Full Policy] schemas=${full.tools.length} estTokens=${fullTokens}`);
  console.log(`[#28 Deferred Casual] schemas=${casual.tools.length} estTokens=${casualTokens} reduction=-${reductionPct}%`);

  const rawDump = JSON.stringify({
    status: "ok",
    file: "node-bot/self-work.js",
    body: "x\n".repeat(3000),
  });
  const compact = compactToolResult("coding__view_file", rawDump, { maxChars: 600 });
  console.log(`[#38 State Compaction] chars ${rawDump.length} -> ${compact.text.length} (-${((1 - compact.text.length / rawDump.length) * 100).toFixed(1)}%)`);
})();
