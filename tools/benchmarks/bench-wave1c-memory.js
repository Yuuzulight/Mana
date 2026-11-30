"use strict";

// Wave 1C Benchmark: RAW-RAG latency (#50), Self-RAG gate accuracy & latency saved (#51),
// and shiori-bert CPU segmentation latency (#52).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createSessionSearchIndex } = require("../../node-bot/session-search-index");
const { shouldRetrieve } = require("../../node-bot/ai/retriever-runtime");
const { segmentConversationTopics } = require("../../node-bot/utils/topic-segmenter");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-w1c-bench-"));
const idx = createSessionSearchIndex({ dbPath: path.join(tmpDir, "search.db") });

for (let i = 0; i < 500; i += 1) {
  idx.indexTurn({
    sessionId: `s-${i % 10}`,
    turn: {
      user: i === 312 ? "Remember how we tuned --cache-reuse 256 for RTX 5080 Qwen3.5-9B?" : `Casual chat turn ${i} coffee and raid banter`,
      assistant: i === 312 ? "Yes, --cache-reuse 256 with >= 1.0 GB free VRAM headroom." : `Reply ${i}`,
      at: new Date(Date.now() - (500 - i) * 60000).toISOString(),
    },
  });
}

const t0 = performance.now();
const hits = idx.hybridSearch({ query: '"cache-reuse" "RTX 5080"', limit: 5 });
const hybridMs = performance.now() - t0;

// 40-prompt Self-RAG labeled eval
const evalSet = [
  ...Array.from({ length: 20 }, (_, i) => ({
    text: ["hey", "lol", "nice!", "thanks!", "good morning", "haha true", "oof", "gg", "ok", "brb",
      "cool", "same", "mood", "yep", "nope", "aww", "rip", "ty", "gn", "hehe"][i],
    expected: false,
  })),
  ...Array.from({ length: 20 }, (_, i) => ({
    text: [
      "Remember what we talked about yesterday?",
      "Where is checkToolCallArgs implemented?",
      "What did I say my keyboard switch is?",
      "Check node-bot/ai/tool-source.js for deferred loading",
      "How does Qwen3-TTS compare to VoxCPM2?",
      "Explain why CubismMotionFile clamps duration",
      "Find our earlier FFXIV parse notes",
      "What is our RTX 5080 VRAM limit?",
      "Look up the DuetBench-2 pass threshold",
      "Which branch has Wave 1A changes?",
      "Can you search our past chats for CUDA?",
      "Why did arcana-m2-soak.test.js fail?",
      "How does Self-RAG save embedder latency?",
      "Remind me what issue #1385 covers",
      "What does memory-vault.js sync?",
      "Show me the bug in server-config.js",
      "Did we drop Fish Speech?",
      "What port does qwen3tts_service.py listen on?",
      "Explain Raw-RAG vs GraphRAG in our vault",
      "Find functions in ast-symbol-index.js",
    ][i],
    expected: true,
  })),
];

const tGate0 = performance.now();
let correct = 0;
for (const item of evalSet) {
  if (shouldRetrieve({ text: item.text, mode: "everyday" }).retrieve === item.expected) correct += 1;
}
const gateUsPerCall = ((performance.now() - tGate0) * 1000) / evalSet.length;

// Topic segmentation benchmark over 100 turns
const turns100 = Array.from({ length: 100 }, (_, i) => ({
  user: i % 20 < 10 ? `FFXIV raid mechanics turn ${i}` : `Node.js SQLite vector index debugging turn ${i}`,
  assistant: `Response ${i}`,
  at: new Date(Date.now() + i * 60000).toISOString(),
}));
const tSeg0 = performance.now();
const segs = segmentConversationTopics(turns100);
const segMs = performance.now() - tSeg0;

console.log("=== WAVE 1C BENCHMARK ===");
console.log(`[#50 RAW-RAG Hybrid 500-turn] latency=${hybridMs.toFixed(3)}ms hits=${hits.length}`);
console.log(`[#51 Self-RAG Gate 40-prompt] accuracy=${correct}/${evalSet.length} (${((correct / evalSet.length) * 100).toFixed(1)}%) latency=${gateUsPerCall.toFixed(2)}us/call (bypasses ~180ms embedder+reranker on banter)`);
console.log(`[#52 Topic Segmenter 100-turn] latency=${segMs.toFixed(3)}ms segments=${segs.length}`);

idx.close();
fs.rmSync(tmpDir, { recursive: true, force: true });
