const assert = require("node:assert/strict");
const express = require("express");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { createAcpMemoryStore } = require("../acp-memory-store");
const { sessionsCapability } = require("../capabilities/sessions-capability");
const { withServer } = require("./helpers");

function fakeStore(overrides = {}) {
  return {
    listSessions: () => [],
    getSession: () => null,
    getSessionTurnsPage: () => null,
    renameSession: () => null,
    setSessionGoal: () => null,
    deleteSession: () => false,
    ...overrides,
  };
}

test("branching through a saved turn omits later replies and rejects a stale selection", async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "mana-branch-"));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  const store = createAcpMemoryStore({ dataDir });
  const sessionId = "original";
  await store.appendTurn({ sessionId, user: "Earlier", assistant: "Earlier answer" });
  store.appendEvent({ sessionId, kind: "task", text: "Task completed" });
  let turnAt;
  await store.appendTurn({
    sessionId, user: "Selected", assistant: "Selected answer", onSaved: (turn) => { turnAt = turn.at; },
  });
  await store.appendTurn({ sessionId, user: "Later", assistant: "Later answer" });
  const app = express();
  app.use(express.json());
  sessionsCapability.registerRoutes(app, { acpMemoryStore: store });

  await withServer(app, async (baseUrl) => {
    const fork = (at) => fetch(`${baseUrl}/sessions/original/fork`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnAt: at }),
    });
    const response = await fork(turnAt);
    assert.equal(response.status, 200);
    const branch = await response.json();
    assert.equal(branch.branchTurnIndex, 2);
    assert.deepEqual(branch.turns.map(turn => turn.user ?? turn.role), ["Earlier", "event", "Selected"]);
    assert.equal(store.getSession(sessionId).turns.length, 4);

    assert.equal((await fork("2001-01-01T00:00:00.000Z")).status, 404);
    assert.equal((await fork("")).status, 400);
    assert.equal(store.listSessions().length, 2);
  });
});

test("session lists include project grouping metadata without changing search scope", async () => {
  const app = express();
  const sessions = [{ sessionId: 'a', name: 'Assigned' }, { sessionId: 'b', name: 'Ungrouped' }];
  sessionsCapability.registerRoutes(app, {
    acpMemoryStore: fakeStore({ listSessions: () => sessions, sessionIdsMatching: () => new Set(['a']) }),
    projectsStore: { projectForSession: id => id === 'a' ? { id: 'alpha', name: 'Alpha' } : null },
  });
  await withServer(app, async baseUrl => {
    const all = await (await fetch(`${baseUrl}/sessions`)).json();
    assert.equal(all.sessions[0].projectId, 'alpha');
    assert.equal(all.sessions[0].projectName, 'Alpha');
    assert.equal(all.sessions[1].projectId, null);
    const filtered = await (await fetch(`${baseUrl}/sessions?q=needle`)).json();
    assert.equal(filtered.sessions.length, 1);
    assert.equal(filtered.sessions[0].projectId, 'alpha');
    assert.equal(filtered.query, 'needle');
    assert.equal(sessions[0].projectId, undefined);
  });
});

test("sessions capability lists sessions from the store", async () => {
  const app = express();
  app.use(express.json());
  sessionsCapability.registerRoutes(app, {
    acpMemoryStore: fakeStore({
      listSessions: () => [
        { sessionId: "a", name: "First chat", createdAt: "t1", updatedAt: "t2", turnCount: 2 },
      ],
    }),
  });

  await withServer(app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/sessions`);
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.sessions.length, 1);
    assert.equal(payload.sessions[0].sessionId, "a");
  });
});

test("sessions capability returns a single session or 404", async () => {
  const app = express();
  app.use(express.json());
  sessionsCapability.registerRoutes(app, {
    acpMemoryStore: fakeStore({
      getSession: (id) => (id === "known" ? { sessionId: "known", turns: [] } : null),
    }),
  });

  await withServer(app, async (baseUrl) => {
    const ok = await fetch(`${baseUrl}/sessions/known`);
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).sessionId, "known");

    const missing = await fetch(`${baseUrl}/sessions/unknown`);
    assert.equal(missing.status, 404);
  });
});

test("sessions capability exports a known session as ShareGPT JSONL, and 404s for an unknown one", async () => {
  const app = express();
  app.use(express.json());
  sessionsCapability.registerRoutes(app, {
    acpMemoryStore: fakeStore({
      getSession: (id) =>
        id === "known"
          ? { sessionId: "known", turns: [{ user: "hi", assistant: "hello" }] }
          : null,
    }),
  });

  await withServer(app, async (baseUrl) => {
    const ok = await fetch(`${baseUrl}/sessions/known/export`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("content-type") || "", /application\/x-ndjson/);
    assert.match(ok.headers.get("content-disposition") || "", /attachment.*known\.jsonl/);
    const body = await ok.text();
    assert.deepEqual(JSON.parse(body.trim()), {
      id: "known",
      conversations: [
        { from: "human", value: "hi" },
        { from: "gpt", value: "hello" },
      ],
    });

    const missing = await fetch(`${baseUrl}/sessions/unknown/export`);
    assert.equal(missing.status, 404);
  });
});

test("sessions capability pages a session's turns and reports 404 for unknown sessions", async () => {
  const app = express();
  app.use(express.json());
  let lastCall = null;
  sessionsCapability.registerRoutes(app, {
    acpMemoryStore: fakeStore({
      getSessionTurnsPage: (id, opts) => {
        lastCall = [id, opts];
        return id === "known"
          ? { turns: [{ user: "hi", assistant: "hello" }], hasMore: true, nextBefore: 3, total: 25 }
          : null;
      },
    }),
  });

  await withServer(app, async (baseUrl) => {
    const ok = await fetch(`${baseUrl}/sessions/known/turns?limit=20&before=23`);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.hasMore, true);
    assert.equal(body.total, 25);
    assert.deepEqual(lastCall, ["known", { before: 23, limit: 20 }]);

    const missing = await fetch(`${baseUrl}/sessions/unknown/turns`);
    assert.equal(missing.status, 404);
  });
});

test("sessions capability renames a session and validates the body", async () => {
  const app = express();
  app.use(express.json());
  let renameCall = null;
  sessionsCapability.registerRoutes(app, {
    acpMemoryStore: fakeStore({
      renameSession: (id, name) => {
        renameCall = [id, name];
        return id === "known" ? { sessionId: id, name } : null;
      },
    }),
  });

  await withServer(app, async (baseUrl) => {
    const missingName = await fetch(`${baseUrl}/sessions/known`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(missingName.status, 400);

    const ok = await fetch(`${baseUrl}/sessions/known`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "New name" }),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(renameCall, ["known", "New name"]);

    const notFound = await fetch(`${baseUrl}/sessions/missing`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "New name" }),
    });
    assert.equal(notFound.status, 404);
  });
});

test("sessions capability sets a session's goal, and clears it with an empty string", async () => {
  const app = express();
  app.use(express.json());
  let goalCall = null;
  sessionsCapability.registerRoutes(app, {
    acpMemoryStore: fakeStore({
      setSessionGoal: (id, goal) => {
        goalCall = [id, goal];
        return id === "known" ? { sessionId: id, goal: goal || null } : null;
      },
    }),
  });

  await withServer(app, async (baseUrl) => {
    const ok = await fetch(`${baseUrl}/sessions/known`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ goal: "Fix the login bug" }),
    });
    assert.equal(ok.status, 200);
    assert.deepEqual(goalCall, ["known", "Fix the login bug"]);
    assert.equal((await ok.json()).goal, "Fix the login bug");

    const cleared = await fetch(`${baseUrl}/sessions/known`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ goal: "" }),
    });
    assert.equal(cleared.status, 200);
    assert.deepEqual(goalCall, ["known", ""]);
    assert.equal((await cleared.json()).goal, null);

    const notFound = await fetch(`${baseUrl}/sessions/missing`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ goal: "Anything" }),
    });
    assert.equal(notFound.status, 404);
  });
});

test("sessions capability PATCH requires at least one of name or goal", async () => {
  const app = express();
  app.use(express.json());
  sessionsCapability.registerRoutes(app, { acpMemoryStore: fakeStore() });

  await withServer(app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/sessions/known`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /name or goal is required/);
  });
});

test("sessions capability deletes a session and reports 404 when absent", async () => {
  const app = express();
  app.use(express.json());
  sessionsCapability.registerRoutes(app, {
    acpMemoryStore: fakeStore({
      deleteSession: (id) => id === "known",
    }),
  });

  await withServer(app, async (baseUrl) => {
    const ok = await fetch(`${baseUrl}/sessions/known`, { method: "DELETE" });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { deleted: true, sessionId: "known" });

    const missing = await fetch(`${baseUrl}/sessions/nope`, { method: "DELETE" });
    assert.equal(missing.status, 404);
  });
});

test("sessions capability reports health with the current session count", () => {
  const health = sessionsCapability.getHealth({
    acpMemoryStore: fakeStore({ listSessions: () => [{}, {}] }),
  });
  assert.equal(health.status, "configured");
  assert.equal(health.sessionCount, 2);
});

test("#687: GET /sessions?q= keeps only content matches and echoes the query", async () => {
  const sessions = [
    { sessionId: "a", name: "First chat" },
    { sessionId: "b", name: "Second chat" },
  ];
  let asked = null;
  const withIndex = express();
  sessionsCapability.registerRoutes(withIndex, {
    acpMemoryStore: fakeStore({
      listSessions: () => sessions,
      sessionIdsMatching: (q) => {
        asked = q;
        return new Set(["b"]);
      },
    }),
  });
  const noIndex = express();
  sessionsCapability.registerRoutes(noIndex, {
    acpMemoryStore: fakeStore({ listSessions: () => sessions, sessionIdsMatching: () => null }),
  });

  await withServer(withIndex, async (baseUrl) => {
    const payload = await (await fetch(`${baseUrl}/sessions?q=${encodeURIComponent("  deploy ")}`)).json();
    assert.deepEqual(payload, { sessions: [sessions[1]], query: "deploy" });
    const all = await (await fetch(`${baseUrl}/sessions?q=`)).json();
    assert.deepEqual(all, { sessions });
  });
  assert.equal(asked, "deploy");
  await withServer(noIndex, async (baseUrl) => {
    const payload = await (await fetch(`${baseUrl}/sessions?q=deploy`)).json();
    assert.deepEqual(payload, { sessions: [], query: "deploy" });
  });
});

test("sessions export returns Markdown on ?format=markdown, with tool calls only when asked (#1323)", async () => {
  const app = express();
  app.use(express.json());
  sessionsCapability.registerRoutes(app, {
    acpMemoryStore: fakeStore({
      getSession: () => ({
        sessionId: "md",
        turns: [{ user: "hi", assistant: "hello", toolCalls: [{ name: "clock", ok: true, args: {}, result: "noon" }] }],
      }),
    }),
  });

  await withServer(app, async (baseUrl) => {
    const plain = await fetch(`${baseUrl}/sessions/md/export?format=markdown`);
    assert.equal(plain.status, 200);
    assert.match(plain.headers.get("content-type") || "", /text\/markdown/);
    const plainBody = await plain.text();
    assert.match(plainBody, /### You\n\nhi/);
    assert.doesNotMatch(plainBody, /clock/);

    const withTools = await (await fetch(`${baseUrl}/sessions/md/export?format=markdown&tools=1`)).text();
    assert.match(withTools, /\*\*Tool:\*\* `clock`/);
  });
});

test("#1322: sessions capability fork branches a session up to a turnIndex", async () => {
  const app = express();
  app.use(express.json());
  let forkCalledWith = null;
  sessionsCapability.registerRoutes(app, {
    acpMemoryStore: fakeStore({
      forkSession: (sessionId, opts) => {
        forkCalledWith = { sessionId, opts };
        return { sessionId: "branched-1", forkedFrom: sessionId, branchTurnIndex: opts.turnIndex };
      },
    }),
  });

  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/sessions/orig/fork`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 1, name: "Branched Chat" }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.sessionId, "branched-1");
    assert.equal(data.forkedFrom, "orig");
    assert.equal(data.branchTurnIndex, 1);
    assert.deepEqual(forkCalledWith, { sessionId: "orig", opts: { turnIndex: 1, name: "Branched Chat", sessionId: undefined } });
  });
});

test("#1322: sessions capability truncate truncates turns", async () => {
  const app = express();
  app.use(express.json());
  let truncateCalled = null;
  sessionsCapability.registerRoutes(app, {
    acpMemoryStore: fakeStore({
      truncateTurns: (sessionId, turnIndex) => {
        truncateCalled = { sessionId, turnIndex };
        return { sessionId, turns: [] };
      },
    }),
  });

  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/sessions/s1/truncate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ turnIndex: 2 }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(truncateCalled, { sessionId: "s1", turnIndex: 2 });

    const bad = await fetch(`${baseUrl}/sessions/s1/truncate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(bad.status, 400);
  });
});

test("#1322: sessions capability patch turn version switches active version", async () => {
  const app = express();
  app.use(express.json());
  let versionCalled = null;
  sessionsCapability.registerRoutes(app, {
    acpMemoryStore: fakeStore({
      setTurnVersion: (sessionId, turnIndex, versionIndex) => {
        versionCalled = { sessionId, turnIndex, versionIndex };
        return { sessionId, versionIndex };
      },
    }),
  });

  await withServer(app, async (baseUrl) => {
    const res = await fetch(`${baseUrl}/sessions/s1/turns/0/version`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ versionIndex: 1 }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(versionCalled, { sessionId: "s1", turnIndex: 0, versionIndex: 1 });
  });
});
