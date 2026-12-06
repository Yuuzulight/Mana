// #1596: golden-trace harness for turn/memory behaviour.
//
// A scenario (scenarios/<name>.js) drives a real memory store and memory
// gate through a conversation -- turns, facts, capture apps starting and
// stopping, mode switches -- and records what each step would put in front
// of the model. The recording is compared with golden/<name>.json, so a
// change to what reaches the prompt shows up as a diff of that file.
//
// Deterministic: a fixed clock that only moves when a scenario says so, a
// fake process list instead of tasklist, no embeddings or reranker (recall
// falls back to keyword matching), and a fresh temp dir per run.
//
//   node test/traces/run.js            check every scenario
//   node test/traces/run.js --update   rewrite the golden files
//   node test/traces/run.js lock       only scenarios whose name has "lock"
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createAcpMemoryStore } = require("../../acp-memory-store");
const { createMemoryGate } = require("../../memory-gate");

const SCENARIOS_DIR = path.join(__dirname, "scenarios");
const GOLDEN_DIR = path.join(__dirname, "golden");
const START = Date.parse("2026-12-01T20:00:00.000Z");

function createWorld() {
  let clock = START;
  const now = () => new Date(clock).toISOString();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-trace-"));
  let running = [];
  const gate = createMemoryGate({
    now,
    pollMs: 0,
    listProcesses: async () => running,
    log: () => {},
  });
  const store = createAcpMemoryStore({ dataDir, now, memoryScope: gate });
  const steps = [];

  // What the model would be given for `text` in `sessionId` right now:
  // the session memory entries, the related-facts entries, and the fact
  // keys the memory tool lists. Contents only -- sizes and timings vary.
  async function promptFor(sessionId, text) {
    const memory = store.buildPromptMemoryEntries(sessionId);
    const related = await store.getRelatedFactsEntries(text, { excludeSessionId: sessionId });
    return {
      sessionMemory: memory.entries.map((e) => e.content),
      relatedFacts: related.entries.map((e) => e.content),
      memoryToolKeys: store.listFactKeys().map((f) => f.key),
    };
  }

  function gateState() {
    const s = gate.getStatus();
    return { scope: s.scope, mode: s.mode, reasons: s.reasons, engagedAt: s.engagedAt };
  }

  return {
    store,
    gate,
    now,
    // Moves the clock on; turns are timestamped from it.
    tick(ms) {
      clock += ms;
    },
    // Capture apps running from now on; the next poll() sees them.
    async setRunning(apps) {
      running = apps;
      await gate.poll();
    },
    promptFor,
    gateState,
    record(step, observation = {}) {
      steps.push({ step, at: now(), ...observation });
    },
    steps,
    cleanup() {
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function listScenarios(filter = []) {
  return fs
    .readdirSync(SCENARIOS_DIR)
    .filter((f) => f.endsWith(".js"))
    .map((f) => f.replace(/\.js$/, ""))
    .filter((name) => !filter.length || filter.some((part) => name.includes(part)))
    .sort();
}

async function runScenario(name) {
  const scenario = require(path.join(SCENARIOS_DIR, `${name}.js`));
  const world = createWorld();
  try {
    await scenario.run(world);
    return { scenario: name, description: scenario.description, steps: world.steps };
  } finally {
    world.cleanup();
  }
}

function goldenPath(name) {
  return path.join(GOLDEN_DIR, `${name}.json`);
}

function readGolden(name) {
  try {
    return JSON.parse(fs.readFileSync(goldenPath(name), "utf8"));
  } catch {
    return null;
  }
}

function writeGolden(name, trace) {
  fs.mkdirSync(GOLDEN_DIR, { recursive: true });
  fs.writeFileSync(goldenPath(name), `${JSON.stringify(trace, null, 2)}\n`);
}

module.exports = { createWorld, listScenarios, runScenario, readGolden, writeGolden, goldenPath };
