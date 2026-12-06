// #1596: private/public fact visibility, end to end -- the memory store,
// the Obsidian vault round-trip, session search, memory-ask and the routes.
const assert = require("node:assert/strict");
const express = require("express");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createAcpMemoryStore, factVisibility, normalizeVisibility } = require("../acp-memory-store");
const { createMemoryVault, parseNote } = require("../memory-vault");
const { createSessionSearchToolSource } = require("../ai/session-search-tool-source");
const { askMemory } = require("../memory-ask");
const { memoryFactsCapability } = require("../capabilities/memory-facts-capability");
const { withServer } = require("./helpers");

const asUser = { origin: { kind: "user_stated" }, source: "human" };

// A gate stand-in the test flips by hand.
function fakeGate() {
  const state = { public: false, engagedAt: null };
  return {
    state,
    isPublic: () => state.public,
    engagedAt: () => state.engagedAt,
    filterFacts: (facts) => (state.public ? facts.filter((f) => factVisibility(f) === "public") : facts),
  };
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("visibility normalizes, and a fact without one reads as private", () => {
  assert.equal(normalizeVisibility(" Public "), "public");
  assert.equal(normalizeVisibility("secret"), null);
  assert.equal(factVisibility({}), "private");
  assert.equal(factVisibility({ visibility: "public" }), "public");
});

test("a new fact takes the scope it was said in unless one is given", () => {
  const gate = fakeGate();
  const store = createAcpMemoryStore({ dataDir: tempDir("mana-vis-"), memoryScope: gate });
  store.rememberFact({ key: "said in private", text: "Said off stream.", ...asUser });
  gate.state.public = true;
  store.rememberFact({ key: "said on stream", text: "Said on stream.", ...asUser });
  store.rememberFact({ key: "forced private", text: "Marked private.", visibility: "private", ...asUser });
  const byKey = Object.fromEntries(store.listFacts().map((f) => [f.key, f.visibility]));
  assert.deepEqual(byKey, { "said in private": "private", "said on stream": "public", "forced private": "private" });
});

test("visibility changes through rememberFact and setFactVisibility; stream-safe hides private facts", async () => {
  const gate = fakeGate();
  const store = createAcpMemoryStore({ dataDir: tempDir("mana-vis-"), memoryScope: gate });
  store.rememberFact({ key: "medication", text: "Takes medication for migraines.", ...asUser });
  const restated = store.rememberFact({ key: "medication", text: "Takes medication for migraines.", visibility: "public", ...asUser });
  assert.equal(restated.decision, "update", "a visibility change alone is a write");
  assert.equal(store.setFactVisibility("medication", "private").visibility, "private");
  assert.equal(store.setFactVisibility("nope", "public").found, false);
  assert.throws(() => store.setFactVisibility("medication", "secret"), /visibility must be/);

  gate.state.public = true;
  assert.deepEqual(store.listFactKeys(), []);
  assert.equal(store.getRelatedFacts("my migraines medication"), "");
  const { entries } = await store.getRelatedFactsEntries("my migraines medication");
  assert.deepEqual(entries, []);

  gate.state.public = false;
  assert.deepEqual(store.listFactKeys().map((f) => f.key), ["medication"]);
  assert.match(store.getRelatedFacts("my migraines medication"), /medication/);
});

test("stream-safe also withholds a private standing reminder", async () => {
  const gate = fakeGate();
  // Standing intents match by embedding (as in screen-intents.test.js).
  const computeEmbeddingsFn = async (texts) => texts.map((t) => (/rent/i.test(t) ? [1, 0] : [0, 1]));
  const store = createAcpMemoryStore({ dataDir: tempDir("mana-vis-"), memoryScope: gate, computeEmbeddingsFn });
  store.rememberFact({ key: "rent", text: "the rent is due on the 1st", trigger: "my rent payment", ...asUser });
  await store.matchIntents("hello"); // the first call only backfills the trigger's vector
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await store.matchIntents("rent payment due")).length, 1);
  gate.state.public = true;
  assert.equal((await store.matchIntents("rent payment due")).length, 0);
});

test("buildPromptMemory applies the mid-session lock too (the ACP agent's path)", async () => {
  let clock = Date.parse("2026-12-01T20:00:00.000Z");
  const now = () => new Date(clock).toISOString();
  const gate = fakeGate();
  const store = createAcpMemoryStore({ dataDir: tempDir("mana-vis-"), now, memoryScope: gate });
  await store.appendTurn({ sessionId: "s", user: "my bank PIN worries me", assistant: "Let's talk it through." });
  clock += 60_000;
  gate.state.public = true;
  gate.state.engagedAt = now();
  assert.equal(store.buildPromptMemory("s"), "");
  clock += 60_000;
  await store.appendTurn({ sessionId: "s", user: "hello stream", assistant: "Hi chat!" });
  const text = store.buildPromptMemory("s");
  assert.match(text, /hello stream/);
  assert.doesNotMatch(text, /bank/);
  // A gate that can't say when it engaged keeps every turn out.
  gate.state.engagedAt = null;
  assert.equal(store.buildPromptMemory("s"), "");
});

test("a memory scope that throws fails closed", async () => {
  const store = createAcpMemoryStore({
    dataDir: tempDir("mana-vis-"),
    memoryScope: { isPublic: () => { throw new Error("gate down"); }, engagedAt: () => null },
  });
  store.rememberFact({ key: "secret", text: "A private thing.", visibility: "private", ...asUser });
  assert.deepEqual(store.listFactKeys(), []);
});

function vaultSetup() {
  const root = tempDir("mana-vis-vault-");
  const vaultDir = path.join(root, "vault");
  fs.mkdirSync(vaultDir);
  const store = createAcpMemoryStore({ dataDir: path.join(root, "memory") });
  const approvals = [];
  const approvalGate = { requestApproval: async (type, request) => approvals.push({ type, ...request }) };
  const vault = createMemoryVault({ store, vaultDir, approvalGate, watch: false, log: () => {}, now: () => Date.now() });
  const file = (rel) => path.join(vaultDir, rel);
  return { store, vault, approvals, file };
}

test("the vault writes visibility, applies private directly and asks before making a fact public", () => {
  const t = vaultSetup();
  t.store.rememberFact({ key: "diagnosis", text: "Has ADHD.", ...asUser });
  t.store.rememberFact({ key: "game", text: "Plays Celeste.", visibility: "public", ...asUser });
  t.vault.sync();
  assert.equal(parseNote(fs.readFileSync(t.file("Facts/diagnosis.md"), "utf8")).header.visibility, "private");
  assert.equal(parseNote(fs.readFileSync(t.file("Facts/game.md"), "utf8")).header.visibility, "public");

  const edit = (rel, from, to) => fs.writeFileSync(t.file(rel), fs.readFileSync(t.file(rel), "utf8").replace(from, to));
  edit("Facts/game.md", "visibility: public", "visibility: private");
  edit("Facts/diagnosis.md", "visibility: private", "visibility: public");
  t.vault.sync();
  const facts = Object.fromEntries(t.store.listFacts().map((f) => [f.key, factVisibility(f)]));
  assert.equal(facts.game, "private", "making a fact private applies at once");
  assert.equal(facts.diagnosis, "private", "making a fact public waits for the user's OK");
  assert.equal(t.approvals.length, 1);
  assert.equal(t.approvals[0].type, "memory-vault-visibility");
  assert.deepEqual(t.approvals[0].payload, { key: "diagnosis", visibility: "public" });
});

test("a brand-new vault note starts private even if its header says public", () => {
  const t = vaultSetup();
  fs.mkdirSync(t.file("Facts"), { recursive: true });
  fs.writeFileSync(
    t.file("Facts/address.md"),
    "---\nstatus: active\npinned: false\ncategory: about-you\nvisibility: public\n---\n\nLives at 12 Example Street.\n",
  );
  t.vault.sync();
  assert.equal(factVisibility(t.store.listFacts().find((f) => f.key === "address")), "private");
});

test("session search: stream-safe limits it to this session since the lock", async () => {
  const calls = [];
  const gate = fakeGate();
  const store = { searchSessions: async (params) => (calls.push(params), [{ text: "hit" }]) };
  const source = createSessionSearchToolSource({ acpMemoryStore: store, sessionId: "live", memoryGate: gate });

  await source.executeTool("session_search__query", { query: "rent", scope: "all_sessions" });
  assert.equal(calls[0].sessionId, undefined, "private scope can search every session");

  gate.state.public = true;
  gate.state.engagedAt = "2026-12-01T20:00:00.000Z";
  const result = JSON.parse(await source.executeTool("session_search__query", { query: "rent", scope: "all_sessions" }));
  assert.equal(calls[1].sessionId, "live");
  assert.equal(calls[1].since, "2026-12-01T20:00:00.000Z");
  assert.match(result.note, /Stream-safe/);

  gate.state.engagedAt = null;
  const none = JSON.parse(await source.executeTool("session_search__query", { query: "rent" }));
  assert.deepEqual(none.results, []);
  assert.equal(calls.length, 2, "no search without a lock time");
});

test("memory-ask only reads public facts and skips past conversations while stream-safe", async () => {
  const gate = fakeGate();
  gate.state.public = true;
  const store = {
    listFacts: () => [
      { key: "therapist", text: "Sees Dr. Mori on Tuesdays.", status: "active" },
      { key: "game", text: "Plays Celeste.", status: "active", visibility: "public" },
    ],
  };
  let searched = false;
  const searchIndex = { search: () => ((searched = true), []) };
  let prompt = "";
  await askMemory({
    store,
    searchIndex,
    gate,
    request: "change my game to Hades",
    runModel: async (p) => ((prompt = p), '{"reply":"Okay?","changes":[]}'),
  });
  assert.match(prompt, /Celeste/);
  assert.doesNotMatch(prompt, /Mori/);
  assert.equal(searched, false);
});

test("routes: set a fact's visibility, read and change the memory scope", async () => {
  const visibilityCalls = [];
  const modeCalls = [];
  const signalCalls = [];
  const status = { scope: "public", mode: "public", reasons: ["switched on by you"] };
  const app = express();
  app.use(express.json());
  memoryFactsCapability.registerRoutes(app, {
    checkAdminAuth: () => true,
    acpMemoryStore: {
      listFacts: () => [{ key: "a", text: "x", status: "active" }],
      setFactVisibility: (key, visibility) => (visibilityCalls.push([key, visibility]), { key, found: true, visibility }),
    },
    memoryGate: {
      getStatus: () => status,
      setMode: (mode) => (modeCalls.push(mode), status),
      setSignal: (name, active) => (signalCalls.push([name, active]), status),
    },
  });

  await withServer(app, async (baseUrl) => {
    const post = (url, body) =>
      fetch(`${baseUrl}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

    const list = await (await fetch(`${baseUrl}/admin/memory/facts`)).json();
    assert.equal(list.facts[0].visibility, "private", "an old fact is listed as private");

    assert.equal((await post("/admin/memory/facts/a/visibility", { visibility: "public" })).status, 200);
    assert.equal((await post("/admin/memory/facts/a/visibility", { visibility: "loud" })).status, 400);
    assert.deepEqual(visibilityCalls, [["a", "public"]]);

    const scope = await (await fetch(`${baseUrl}/api/memory/scope`)).json();
    assert.equal(scope.scope, "public");
    assert.equal((await post("/api/memory/scope", { mode: "public" })).status, 200);
    assert.equal((await post("/api/memory/scope", { signal: "recording", active: true })).status, 200);
    assert.equal((await post("/api/memory/scope", {})).status, 400);
    assert.deepEqual(modeCalls, ["public"]);
    assert.deepEqual(signalCalls, [["recording", true]]);
  });
});

test("routes: the scope API answers 503 without a gate and 401 without auth", async () => {
  const app = express();
  app.use(express.json());
  memoryFactsCapability.registerRoutes(app, { checkAdminAuth: () => true, acpMemoryStore: { listFacts: () => [] } });
  await withServer(app, async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}/api/memory/scope`)).status, 503);
  });

  const locked = express();
  locked.use(express.json());
  memoryFactsCapability.registerRoutes(locked, {
    checkAdminAuth: (req, res) => (res.status(401).json({ ok: false }), false),
    acpMemoryStore: { listFacts: () => [] },
    memoryGate: { getStatus: () => ({}), setMode: () => ({}) },
  });
  await withServer(locked, async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}/api/memory/scope`)).status, 401);
    const res = await fetch(`${baseUrl}/api/memory/scope`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "private" }),
    });
    assert.equal(res.status, 401);
  });
});
