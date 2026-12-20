const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { withServer, useTempDir } = require("./helpers");

useTempDir("MANA_UPLOAD_TMP_DIR");
if (!process.env.MANA_ACP_MEMORY_DIR) {
  const memDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-coding-hub-mem-"));
  process.env.MANA_ACP_MEMORY_DIR = memDir;
  process.on("exit", () => {
    try {
      fs.rmSync(memDir, { recursive: true, force: true });
    } catch {
      // SQLite handles may still be closing on Windows exit.
    }
  });
}

const { createApp } = require("../server");
const { createAgentActivity } = require("../agent-activity");
const { createEditorIntegrations } = require("../zed-integration");
const { createSnapshotStore } = require("../snapshot-store");
const { MobileDeviceStore } = require("../mobile-device-store");
const { createWorktreeManager } = require("../coding-hub/worktree-manager");
const { createAgentRegistry } = require("../coding-hub/agent-adapters");
const {
  parseExplicitAgentRequest,
  evaluateHandoffHeuristics,
  selectAgentAndConsent,
} = require("../coding-hub/handoff-policy");
const { createPreferencesStore } = require("../coding-hub/preferences-store");
const { createCodingHub } = require("../coding-hub/coding-hub");

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
}

function makeTempRepo() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mana-coding-hub-repo-"));
  const repoPath = path.join(base, "repo");
  const worktreeRoot = path.join(base, "worktrees");
  const snapshotsDir = path.join(base, "snapshots");
  const prefsFile = path.join(base, "coding-hub-preferences.json");
  fs.mkdirSync(repoPath, { recursive: true });
  git(repoPath, "init");
  git(repoPath, "config", "user.name", "Mana Test");
  git(repoPath, "config", "user.email", "mana-test@example.com");

  fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repoPath, "src", "math.js"),
    "function add(a, b) {\n  return a - b;\n}\n\nmodule.exports = { add };\n",
    "utf8",
  );
  fs.writeFileSync(path.join(repoPath, "src", "obsolete.js"), "// old helper\n", "utf8");
  git(repoPath, "add", ".");
  git(repoPath, "commit", "-m", "initial commit");

  return {
    base,
    repoPath,
    worktreeRoot,
    snapshotsDir,
    prefsFile,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

function makeFakeAppDeps(extra = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-coding-hub-app-"));
  const deviceStore = new MobileDeviceStore(path.join(tmpDir, "devices.json"));
  const snapshotsDir = path.join(tmpDir, "snapshots");
  const acpDataDir = path.join(tmpDir, "acp-data");
  fs.mkdirSync(acpDataDir, { recursive: true });
  return {
    tmpDir,
    deviceStore,
    acpMemoryStore: {
      dataDir: acpDataDir,
      listFacts: () => [],
      listSessions: () => [],
      matchIntents: () => [],
      getSession: () => null,
      appendEvent: () => {},
    },
    editors: createEditorIntegrations({ snapshotsDir }),
    codingHubPreferencesPath: path.join(tmpDir, "coding-hub-preferences.json"),
    codingHubWorktreeRoot: path.join(tmpDir, "worktrees"),
    buildAssistantReply: async (text) => `Reply: ${text}`,
    synthesizeReply: async () => Buffer.from("RIFFfakewav"),
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
    ...extra,
  };
}

test("worktree isolation: agent edits isolated worktree, relays progress & working state, and delivers pending review proposals without touching real branch before approval", async (t) => {
  const ctx = makeTempRepo();
  t.after(ctx.cleanup);

  const zedIntegration = createEditorIntegrations({ snapshotsDir: ctx.snapshotsDir });
  const agentActivity = createAgentActivity();
  const trayPayloads = [];
  let observedDuringRun = null;

  const hub = createCodingHub({
    worktreeRoot: ctx.worktreeRoot,
    preferencesFilePath: ctx.prefsFile,
    zedIntegration,
    agentActivity,
    snapshotStore: createSnapshotStore({ dataDir: ctx.snapshotsDir }),
    notifyTray: async (payload) => trayPayloads.push(payload),
    localRunner: async ({ worktreePath, onProgress }) => {
      observedDuringRun = {
        worktreePath,
        activeRuns: agentActivity.list(),
      };
      onProgress({ stage: "editing", message: "Fixing add() in isolated worktree", percent: 50 });

      // Modify existing file, add a new file, and delete an obsolete file inside worktree only.
      fs.writeFileSync(
        path.join(worktreePath, "src", "math.js"),
        "function add(a, b) {\n  return a + b;\n}\n\nmodule.exports = { add };\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(worktreePath, "src", "extra.js"),
        "exports.double = (x) => x * 2;\n",
        "utf8",
      );
      fs.rmSync(path.join(worktreePath, "src", "obsolete.js"));

      return { ok: true, summary: "Fixed add(), added extra.js, removed obsolete.js" };
    },
  });

  const run = await hub.startRun({
    task: "Fix add() in math.js",
    projectPath: ctx.repoPath,
  });

  assert.equal(run.status, "completed");
  assert.equal(run.agentId, "local");
  assert.notEqual(observedDuringRun.worktreePath, ctx.repoPath);
  // Temporary worktree was cleaned up after collecting changes.
  assert.equal(fs.existsSync(run.worktreePath), false);

  // Progress was relayed to agentActivity & tray/avatar working indicator (#661).
  assert.equal(observedDuringRun.activeRuns.length, 1);
  assert.equal(observedDuringRun.activeRuns[0].tool, "coding_hub:local");
  assert.equal(agentActivity.list().length, 0);
  assert.ok(trayPayloads.some((p) => p.type === "coding-hub" && p.state === "working" && p.working === true));
  assert.ok(trayPayloads.some((p) => p.type === "coding-hub" && p.working === false));

  // Real repo branch MUST remain completely untouched before approval!
  assert.match(fs.readFileSync(path.join(ctx.repoPath, "src", "math.js"), "utf8"), /return a - b;/);
  assert.equal(fs.existsSync(path.join(ctx.repoPath, "src", "extra.js")), false);
  assert.equal(fs.existsSync(path.join(ctx.repoPath, "src", "obsolete.js")), true);
  assert.equal(git(ctx.repoPath, "status", "--porcelain"), "");

  // Modified file arrived as a normal pending edit proposal in zedIntegration.
  const proposals = zedIntegration.listEditProposals();
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].relativePath, "src/math.js");
  assert.equal(proposals[0].status, "pending");
  assert.match(zedIntegration.getEditProposal(proposals[0].id).diff, /\+\s*return a \+ b;/);

  // Newly created and deleted files arrived as safe pending review entries.
  const pendingReviews = hub.listPendingReviews({ runId: run.id });
  assert.equal(pendingReviews.length, 3);
  const addedReview = pendingReviews.find((r) => r.relativePath === "src/extra.js");
  const deletedReview = pendingReviews.find((r) => r.relativePath === "src/obsolete.js");
  assert.equal(addedReview.changeType, "added");
  assert.equal(deletedReview.changeType, "deleted");

  // Approving the normal edit proposal and pending reviews applies them to the real branch.
  zedIntegration.approveEditProposal(proposals[0].id);
  hub.approvePendingReview(addedReview.id);
  hub.approvePendingReview(deletedReview.id);

  assert.match(fs.readFileSync(path.join(ctx.repoPath, "src", "math.js"), "utf8"), /return a \+ b;/);
  assert.equal(fs.existsSync(path.join(ctx.repoPath, "src", "extra.js")), true);
  assert.equal(fs.existsSync(path.join(ctx.repoPath, "src", "obsolete.js")), false);
});

test("cloud consent gate: cloud agents never start without explicit yes, and run only after approveRun", async (t) => {
  const ctx = makeTempRepo();
  t.after(ctx.cleanup);

  let claudeRuns = 0;
  let codexRuns = 0;
  const zedIntegration = createEditorIntegrations({ snapshotsDir: ctx.snapshotsDir });

  const registry = createAgentRegistry({
    includeBuiltins: false,
    adapters: [
      {
        id: "local",
        name: "Mana Local Agent",
        kind: "local",
        isAvailable: async () => true,
        run: async () => ({ ok: true }),
      },
      {
        id: "claude-code",
        name: "Claude Code",
        kind: "cloud",
        isAvailable: async () => true,
        run: async ({ worktreePath }) => {
          claudeRuns += 1;
          fs.writeFileSync(
            path.join(worktreePath, "src", "math.js"),
            "function add(a, b) {\n  return a + b;\n}\n\nmodule.exports = { add };\n",
            "utf8",
          );
          return { ok: true, summary: "Claude fixed add()" };
        },
      },
      {
        id: "codex",
        name: "Codex",
        kind: "cloud",
        isAvailable: async () => true,
        run: async () => {
          codexRuns += 1;
          return { ok: true, summary: "Codex done" };
        },
      },
    ],
  });

  const hub = createCodingHub({
    worktreeRoot: ctx.worktreeRoot,
    preferencesFilePath: ctx.prefsFile,
    zedIntegration,
    agentRegistry: registry,
  });

  // Explicit naming in prompt still hits cloud-consent gate first.
  const waitingRun = await hub.startRun({
    task: "Use Claude Code to fix add() in math.js",
    projectPath: ctx.repoPath,
  });
  assert.equal(waitingRun.status, "awaiting_cloud_approval");
  assert.equal(waitingRun.agentId, "claude-code");
  assert.equal(waitingRun.requiresCloudApproval, true);
  assert.equal(claudeRuns, 0);
  assert.equal(waitingRun.worktreePath, null);

  // Explicit rejection/cancel never executes the cloud agent.
  const waitingCodex = await hub.startRun({
    task: "Have Codex do it",
    projectPath: ctx.repoPath,
  });
  assert.equal(waitingCodex.status, "awaiting_cloud_approval");
  const cancelled = await hub.cancelRun(waitingCodex.id);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(codexRuns, 0);

  // Explicit approval runs Claude Code in its own worktree and returns pending proposal.
  const completed = await hub.approveRun(waitingRun.id);
  assert.equal(completed.status, "completed");
  assert.equal(claudeRuns, 1);
  assert.equal(completed.proposals.length, 1);
  assert.match(zedIntegration.getEditProposal(completed.proposals[0].id).diff, /return a \+ b;/);
});

test("handoff policy heuristics: explicit naming, big-task triggers, and 2-local-failure handoff suggestion", async (t) => {
  assert.equal(parseExplicitAgentRequest("have Codex do it")?.agentId, "codex");
  assert.equal(parseExplicitAgentRequest("use Claude Code on this")?.agentId, "claude-code");
  assert.equal(parseExplicitAgentRequest("fix typo")?.agentId ?? null, null);

  const refactorHandoff = evaluateHandoffHeuristics({ task: "Refactor the auth layer" });
  assert.equal(refactorHandoff.shouldSuggest, true);
  assert.ok(refactorHandoff.reasons.includes("refactor"));
  assert.match(refactorHandoff.message, /Claude Code/);

  const manyFilesHandoff = evaluateHandoffHeuristics({
    task: "Update imports",
    targetFiles: ["a.js", "b.js", "c.js", "d.js", "e.js"],
  });
  assert.equal(manyFilesHandoff.shouldSuggest, true);
  assert.ok(manyFilesHandoff.reasons.includes("many_files"));

  const failingTestsHandoff = evaluateHandoffHeuristics({
    task: "There are failing tests in CI",
  });
  assert.equal(failingTestsHandoff.shouldSuggest, true);
  assert.ok(failingTestsHandoff.reasons.includes("failing_tests"));

  const longGoalHandoff = evaluateHandoffHeuristics({
    task: "word ".repeat(60),
  });
  assert.equal(longGoalHandoff.shouldSuggest, true);
  assert.ok(longGoalHandoff.reasons.includes("long_goal"));

  // Local-first default with no triggers produces no handoff suggestion.
  const normal = selectAgentAndConsent({
    task: "Rename variable x to count",
    adapters: [
      { id: "local", name: "Mana Local Agent", kind: "local", available: true },
      { id: "claude-code", name: "Claude Code", kind: "cloud", available: true },
    ],
  });
  assert.equal(normal.agentId, "local");
  assert.equal(normal.canExecute, true);
  assert.equal(normal.handoffSuggestion.shouldSuggest, false);

  // Test two consecutive local failures triggering the handoff suggestion in codingHub.
  const ctx = makeTempRepo();
  t.after(ctx.cleanup);

  const hub = createCodingHub({
    worktreeRoot: ctx.worktreeRoot,
    preferencesFilePath: ctx.prefsFile,
    zedIntegration: createEditorIntegrations({ snapshotsDir: ctx.snapshotsDir }),
    localRunner: async () => ({ ok: false, error: "tests still failing" }),
    claudeCodeAvailableFn: async () => null,
  });

  const fail1 = await hub.startRun({ task: "Fix bug", projectPath: ctx.repoPath });
  assert.equal(fail1.status, "failed");
  assert.equal(hub.getLocalFailureCount(ctx.repoPath), 1);
  assert.equal(fail1.handoffSuggestion.shouldSuggest, false);

  const fail2 = await hub.startRun({ task: "Fix bug", projectPath: ctx.repoPath });
  assert.equal(fail2.status, "failed");
  assert.equal(hub.getLocalFailureCount(ctx.repoPath), 2);
  assert.equal(fail2.handoffSuggestion.shouldSuggest, true);
  assert.ok(fail2.handoffSuggestion.reasons.includes("repeated_local_failures"));
  assert.match(fail2.handoffSuggestion.message, /failed 2 times/i);
});

test("per-project preferences persist atomically across store reloads and require cloud consent", async (t) => {
  const ctx = makeTempRepo();
  t.after(ctx.cleanup);

  const store1 = createPreferencesStore({ filePath: ctx.prefsFile });
  const saved = store1.set(`${ctx.repoPath}${path.sep}`, "claude-code");
  assert.equal(saved.preferredAgent, "claude-code");

  // Reload from disk in a fresh store instance.
  const store2 = createPreferencesStore({ filePath: ctx.prefsFile });
  const loaded = store2.get(ctx.repoPath);
  assert.equal(loaded.preferredAgent, "claude-code");
  assert.equal(store2.list().length, 1);

  const hub = createCodingHub({
    worktreeRoot: ctx.worktreeRoot,
    preferencesStore: store2,
    zedIntegration: createEditorIntegrations({ snapshotsDir: ctx.snapshotsDir }),
    localRunner: async () => ({ ok: true }),
    claudeCodeAvailableFn: async () => null,
  });

  const run = await hub.startRun({
    task: "Add docs",
    projectPath: ctx.repoPath,
  });
  assert.equal(run.agentId, "claude-code");
  assert.equal(run.selectionSource, "project_preference");
  assert.equal(run.status, "awaiting_cloud_approval");
});

test("built-in codex & claude-code adapters detect availability and invoke via execFile / runner", async (t) => {
  const ctx = makeTempRepo();
  t.after(ctx.cleanup);

  const fakeCodexPath = path.join(ctx.base, "codex-bin");
  fs.writeFileSync(fakeCodexPath, "#!/bin/sh\necho ok\n", "utf8");

  const execCalls = [];
  const registry = createAgentRegistry({
    codexBin: fakeCodexPath,
    worktreeRoot: ctx.base,
    env: { PATH: "safe", apiKey: "x", token: "x", SECRET: "x", password: "x", Credentials: "x", OTHER: "x" },
    execFileFn: async (cmd, args, opts) => {
      execCalls.push({ cmd, args, cwd: opts.cwd, env: opts.env });
      return { stdout: "codex applied patch", stderr: "" };
    },
    claudeCodeAvailableFn: async () => null,
    claudeRunner: async (prompt) => ({ content: `claude ran: ${prompt}`, rounds: 1 }),
  });

  const list = await registry.listWithAvailability();
  assert.equal(list.find((a) => a.id === "codex").available, true);
  assert.equal(list.find((a) => a.id === "claude-code").available, true);

  const codexRes = await registry.get("codex").run({
    task: "Fix tests",
    worktreePath: ctx.repoPath,
  });
  assert.equal(codexRes.ok, true);
  assert.equal(execCalls[0].cmd, fakeCodexPath);
  assert.deepEqual(execCalls[0].args, ["exec", "--cd", ctx.repoPath, "--sandbox", "workspace-write", "--", "Fix tests"]);
  assert.deepEqual(execCalls[0].env, { PATH: "safe" });
  await assert.rejects(registry.get("codex").run({ task: "bad", worktreePath: os.tmpdir() }), /isolated worktree/);
  assert.equal(execCalls.length, 1);
  const offline = createAgentRegistry({ env: { MANA_LOCAL_ONLY: "1" }, codexBin: fakeCodexPath });
  await assert.rejects(offline.get("codex").run({ task: "offline", worktreePath: ctx.repoPath }), /Local-only/);

  const claudeRes = await registry.get("claude-code").run({
    task: "Refactor helper",
    worktreePath: ctx.repoPath,
  });
  assert.equal(claudeRes.ok, true);
  assert.match(claudeRes.output, /claude ran: Refactor helper/);
});

test("cancelRun aborts an active running agent and cleans up its worktree", async (t) => {
  const ctx = makeTempRepo();
  t.after(ctx.cleanup);

  let abortedObserved = false;
  let startedResolve;
  const startedPromise = new Promise((r) => (startedResolve = r));

  const hub = createCodingHub({
    worktreeRoot: ctx.worktreeRoot,
    preferencesFilePath: ctx.prefsFile,
    zedIntegration: createEditorIntegrations({ snapshotsDir: ctx.snapshotsDir }),
    localRunner: ({ signal }) =>
      new Promise((resolve) => {
        startedResolve();
        signal.addEventListener("abort", () => {
          abortedObserved = true;
          resolve({ ok: false, cancelled: true });
        });
      }),
  });

  const runPromise = hub.startRun({
    task: "Long task",
    projectPath: ctx.repoPath,
    runId: "cancel-live-run",
  });
  await startedPromise;
  const cancelled = await hub.cancelRun("cancel-live-run");
  const finished = await runPromise;

  assert.equal(abortedObserved, true);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(finished.status, "cancelled");
  assert.equal(fs.existsSync(path.join(ctx.worktreeRoot, "cancel-live-run")), false);
});

test("HTTP /coding-hub/* routes enforce admin auth, block satellites with 403, validate params, and execute end-to-end", async (t) => {
  const repoCtx = makeTempRepo();
  t.after(repoCtx.cleanup);

  const priorToken = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = "coding-hub-admin-token";
  let cloudExecutions = 0;

  const deps = makeFakeAppDeps({
    codingHubLocalRunner: async ({ worktreePath }) => {
      fs.writeFileSync(
        path.join(worktreePath, "src", "math.js"),
        "function add(a, b) {\n  return a + b;\n}\n\nmodule.exports = { add };\n",
        "utf8",
      );
      return { ok: true, summary: "Local fixed add()" };
    },
    claudeCodeAvailableFn: async () => null,
    codingHubClaudeRunner: async () => {
      cloudExecutions += 1;
      return { content: "Claude done", rounds: 1 };
    },
  });
  t.after(() => {
    deps.cleanup();
    if (priorToken === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = priorToken;
  });

  const app = createApp(deps);
  const adminHeaders = {
    "x-admin-token": "coding-hub-admin-token",
    "content-type": "application/json",
  };

  await withServer(app, async (baseUrl) => {
    // 1. Unauthenticated requests -> 401
    assert.equal((await fetch(`${baseUrl}/coding-hub/agents`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/coding-hub/runs`)).status, 401);

    // 2. Satellite paired token -> 403 Forbidden on every /coding-hub/* route
    const pairReq = await fetch(`${baseUrl}/mobile/pair/request`, {
      method: "POST",
      headers: { "x-admin-token": "coding-hub-admin-token" },
    });
    const { code } = await pairReq.json();
    const pairComp = await fetch(`${baseUrl}/mobile/pair/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, deviceName: "Satellite", deviceType: "satellite", platform: "windows" }),
    });
    const { token: satToken } = await pairComp.json();
    const satHeaders = { "x-device-token": satToken, "content-type": "application/json" };

    for (const [method, routePath] of [
      ["GET", "/coding-hub/agents"],
      ["GET", "/coding-hub/preferences"],
      ["PUT", "/coding-hub/preferences"],
      ["POST", "/coding-hub/runs"],
      ["GET", "/coding-hub/runs"],
      ["GET", "/coding-hub/runs/r1"],
      ["POST", "/coding-hub/runs/r1/approve"],
      ["POST", "/coding-hub/runs/r1/cancel"],
    ]) {
      const res = await fetch(`${baseUrl}${routePath}`, { method, headers: satHeaders });
      assert.equal(res.status, 403, `${method} ${routePath} must return 403 for satellite`);
    }

    // 3. List agents
    const agentsRes = await fetch(`${baseUrl}/coding-hub/agents`, { headers: adminHeaders });
    assert.equal(agentsRes.status, 200);
    const agentsBody = await agentsRes.json();
    assert.ok(agentsBody.agents.some((a) => a.id === "local"));
    assert.ok(agentsBody.agents.some((a) => a.id === "claude-code"));
    assert.ok(agentsBody.agents.some((a) => a.id === "codex"));

    // 4. Preferences PUT/GET + traversal guard
    const badPrefRes = await fetch(`${baseUrl}/coding-hub/preferences`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ projectPath: "../outside", preferredAgent: "local" }),
    });
    assert.equal(badPrefRes.status, 400);

    const putPrefRes = await fetch(`${baseUrl}/coding-hub/preferences`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ projectPath: repoCtx.repoPath, preferredAgent: "local" }),
    });
    assert.equal(putPrefRes.status, 200);
    const getPrefRes = await fetch(
      `${baseUrl}/coding-hub/preferences?projectPath=${encodeURIComponent(repoCtx.repoPath)}`,
      { headers: adminHeaders },
    );
    assert.equal(getPrefRes.status, 200);
    assert.equal((await getPrefRes.json()).preference.preferredAgent, "local");

    // 5. Run local agent via POST /coding-hub/runs -> proposal appears in /editors/workspace/proposals
    const localRunRes = await fetch(`${baseUrl}/coding-hub/runs`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ task: "Fix add()", projectPath: repoCtx.repoPath }),
    });
    assert.equal(localRunRes.status, 200);
    const localRunBody = await localRunRes.json();
    assert.equal(localRunBody.run.status, "completed");
    assert.equal(localRunBody.run.proposals.length, 1);

    const proposalsRes = await fetch(`${baseUrl}/editors/workspace/proposals`, { headers: adminHeaders });
    assert.equal((await proposalsRes.json()).proposals.length, 1);

    // 6. Cloud run awaits explicit approval, then executes on POST /coding-hub/runs/:id/approve
    const cloudRunRes = await fetch(`${baseUrl}/coding-hub/runs`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ task: "Use Claude Code to add docs", projectPath: repoCtx.repoPath }),
    });
    assert.equal(cloudRunRes.status, 202);
    const cloudRun = (await cloudRunRes.json()).run;
    assert.equal(cloudRun.status, "awaiting_cloud_approval");
    assert.equal(cloudExecutions, 0);

    const approveRes = await fetch(`${baseUrl}/coding-hub/runs/${cloudRun.id}/approve`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(approveRes.status, 200);
    assert.equal((await approveRes.json()).run.status, "completed");
    assert.equal(cloudExecutions, 1);

    // 7. Invalid run :id -> 400, unknown :id -> 404
    assert.equal(
      (await fetch(`${baseUrl}/coding-hub/runs/${encodeURIComponent("../bad")}`, { headers: adminHeaders })).status,
      400,
    );
    assert.equal(
      (await fetch(`${baseUrl}/coding-hub/runs/nonexistent-id`, { headers: adminHeaders })).status,
      404,
    );
  });
});

test("review batches reject protected and escaping paths before creating proposals", () => {
  const hub = createCodingHub();
  const run = { projectPath: path.resolve(__dirname, "../..") };
  for (const relativePath of ["node-bot/approval-gate.js", "../outside"]) {
    assert.throws(() => hub.convertChangesToPendingReviews(run, { changes: [{ relativePath }] }), /Protected|escapes/);
  }
});
