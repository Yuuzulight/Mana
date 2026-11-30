"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createSessionSearchIndex, chunkTurnText, rrfFuse } = require("../session-search-index");
const { askMemory } = require("../memory-ask");
const { shouldRetrieve } = require("../ai/retriever-runtime");
const { segmentConversationTopics } = require("../utils/topic-segmenter");
const { segmentSessionTurns } = require("../memory-maintenance");
const { segmentSummariesByTopic } = require("../dream-mode");
const { pageMemoryContext, MAX_TEXT_CHARS } = require("../memory-vault");
const { scoreMemoryItem, rankMemoryItems, synthesizeReflectionCandidates } = require("../proactive");

test("#50 RAW-RAG Primary Recall: 256-tok chunking, RRF fusion, and raw-turn grounding in memory-ask", async () => {
  const longText = "word ".repeat(600);
  const chunks = chunkTurnText(longText, { targetTokens: 256, overlapTokens: 32 });
  assert.ok(chunks.length >= 3);
  assert.ok(chunks[0].length <= 1024);

  const fused = rrfFuse(
    [{ sessionId: "s1", at: "t1", text: "alpha" }, { sessionId: "s1", at: "t2", text: "beta" }],
    [{ sessionId: "s1", at: "t2", text: "beta" }, { sessionId: "s1", at: "t3", text: "gamma" }],
    3,
  );
  assert.equal(fused[0].text, "beta", "item in both lists ranks first under RRF");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-rawrag-"));
  const idx = createSessionSearchIndex({ dbPath: path.join(dir, "s.db") });
  idx.indexTurn({ sessionId: "s1", turn: { user: "My keyboard switch is Gazzew Boba U4T", assistant: "Noted!" } });
  let seenPrompt = "";
  await askMemory({
    store: { listFacts: () => [{ key: "keyboard", text: "Uses tactile switches", status: "active" }] },
    searchIndex: idx,
    request: "Update my keyboard switch note",
    runModel: async (prompt) => {
      seenPrompt = prompt;
      return JSON.stringify({ reply: "Okay?", changes: [] });
    },
  });
  assert.match(seenPrompt, /Gazzew Boba U4T/);
  idx.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("#51 Self-RAG Adaptive Retrieval Gate skips casual banter and triggers on factual/code queries", () => {
  const casual = ["hey", "lol nice!", "thanks!", "good night", "oof", "haha true", "ok"];
  for (const msg of casual) {
    assert.equal(shouldRetrieve({ text: msg, mode: "everyday" }).retrieve, false, `expected skip for "${msg}"`);
  }
  const factual = [
    "Remember what GPU model I bought last month?",
    "Where is buildToolPolicy defined in node-bot/ai/tool-source.js?",
    "What did we decide about Qwen3-TTS vs Fish Speech?",
    "Check why C# CubismMotionFile throws on Bezier segments",
  ];
  for (const msg of factual) {
    assert.equal(shouldRetrieve({ text: msg, mode: "everyday" }).retrieve, true, `expected retrieve for "${msg}"`);
  }
});

test("#52 shiori-bert CPU Topic Segmentation splits distinct topics and time gaps without LLM calls", () => {
  const t0 = Date.parse("2026-11-29T01:00:00Z");
  const turns = [
    { user: "Let's tune FFXIV Savage raid openers for Viper", assistant: "Viper gauge timings align at 2m burst.", at: new Date(t0).toISOString() },
    { user: "What about Viper reawaken burst window?", assistant: "Double reawaken under raid buffs.", at: new Date(t0 + 60000).toISOString() },
    { user: "Now let's fix SQLite FTS5 WAL locking in node-bot", assistant: "Check better-sqlite3 pragma journal_mode.", at: new Date(t0 + 120000).toISOString() },
    { user: "Also check CUDA VRAM headroom on RTX 5080", assistant: "Keep >= 1.0 GB free VRAM.", at: new Date(t0 + 3600000).toISOString() },
  ];
  const segs = segmentConversationTopics(turns, { gapMinutes: 30, minSimilarity: 0.08 });
  assert.ok(segs.length >= 3, `expected >= 3 topic segments, got ${segs.length}`);
  assert.equal(segmentSessionTurns(turns).length, segs.length);
  assert.equal(segmentSummariesByTopic(turns).length, segs.length);
});

test("#55 MemGPT Tiered Context Paging enforces budget and preserves 500-char Facts contract", () => {
  const longFact = "A".repeat(700);
  const paged = pageMemoryContext({
    activeFacts: [
      { key: "pinned_rule", text: longFact, pinned: true },
      { key: "gpu", text: "NVIDIA RTX 5080 16GB GDDR7" },
    ],
    archivalFacts: [
      { key: "old_project", text: "Legacy Electron window manager notes " + "B".repeat(500) },
      { key: "coffee", text: "Prefers iced Americano" },
    ],
    maxWorkingChars: 600,
    query: "RTX 5080 GPU",
  });
  assert.ok(paged.usedChars <= 600);
  assert.ok(paged.working.some((f) => f.key === "pinned_rule"));
  assert.ok(paged.working.some((f) => f.key === "gpu"));
  assert.ok(paged.pagedOut.length >= 1);
  for (const f of [...paged.working, ...paged.pagedOut]) {
    assert.ok(f.text.length <= MAX_TEXT_CHARS);
  }
});

test("#56 Generative Agents scoring ranks by recency*importance*relevance and triggers reflections", () => {
  const fresh = scoreMemoryItem({ recencyHours: 1, importance: 0.9, relevance: 0.9 });
  const stale = scoreMemoryItem({ recencyHours: 240, importance: 0.4, relevance: 0.3 });
  assert.ok(fresh > stale);

  const ranked = rankMemoryItems([
    { id: "old", recencyHours: 100, importance: 0.3, relevance: 0.3 },
    { id: "hot", recencyHours: 2, importance: 0.9, relevance: 0.95 },
  ]);
  assert.equal(ranked[0].id, "hot");

  const ref = synthesizeReflectionCandidates([
    { topic: "raid", importance: 0.9, text: "Cleared M4S prog" },
    { topic: "raid", importance: 0.85, text: "Optimized Viper burst" },
    { topic: "coding", importance: 0.8, text: "Reduced tool schema tokens by 67%" },
  ]);
  assert.equal(ref.triggered, true);
  assert.ok(ref.candidates.length >= 1);
});
