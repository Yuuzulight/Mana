const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { withServer, useTempDir } = require("./helpers");

useTempDir("MANA_UPLOAD_TMP_DIR");
if (!process.env.MANA_ACP_MEMORY_DIR) {
  const memDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-coding-hub-team-mem-"));
  process.env.MANA_ACP_MEMORY_DIR = memDir;
  process.on("exit", () => {
    try {
      fs.rmSync(memDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on Windows exit.
    }
  });
}

const { createApp } = require("../server");
const { createAgentActivity } = require("../agent-activity");
const { createEditorIntegrations } = require("../zed-integration");
const { createSnapshotStore } = require("../snapshot-store");
const { MobileDeviceStore } = require("../mobile-device-store");
const { createCodingHub } = require("../coding-hub/coding-hub");
const {
  createTeamPlanner,
  detectAndResolveFileConflicts,
  normalizeExpectedFilePath,
  pathsOverlap,
} = require("../coding-hub/team-planner");
const { createTeamScheduler } = require("../coding-hub/team-scheduler");
const { createTeamCoordinator } = require("../coding-hub/team-coordinator");

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
}

function makeTempRepo() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mana-team-repo-"));
  const repoPath = path.join(base, "repo");
  const worktreeRoot = path.join(base, "worktrees");
  const snapshotsDir = path.join(base, "snapshots");
  const prefsFile = path.join(base, "coding-hub-preferences.json");
  fs.mkdirSync(repoPath, { recursive: true });
  git(repoPath, "init");
  git(repoPath, "config", "user.name", "Mana Test");
  git(repoPath, "config", "user.email", "mana-test@example.com");

  fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoPath, "test"), { recursive: true });
  fs.mkdirSync(path.join(repoPath, "docs"), { recursive: true });
  fs.writeFileSync(path.join(repoPath, "src", "parser.js"), "exports.parse = () => null;\n", "utf8");
  fs.writeFileSync(path.join(repoPath, "src", "formatter.js"), "exports.fmt = (x) => String(x);\n", "utf8");
  fs.writeFileSync(path.join(repoPath, "test", "parser.test.js"), "// tests\n", "utf8");
  fs.writeFileSync(path.join(repoPath, "docs", "guide.md"), "# Guide\n", "utf8");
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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-team-app-"));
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("team-planner splits goal cleanly without roleplay, normalizes paths, and detects/serializes or flags overlapping files", async () => {
  assert.equal(normalizeExpectedFilePath("./src\\parser.js"), "src/parser.js");
  assert.equal(pathsOverlap("./src\\parser.js", "src/parser.js"), true);
  assert.equal(pathsOverlap("src/", "src/parser.js"), true);
  assert.equal(pathsOverlap("src/parser.js", "docs/guide.md"), false);
  assert.throws(() => normalizeExpectedFilePath("../secret.txt"), /\.\./);

  const planner = createTeamPlanner();
  const autoPlan = await planner.propose({
    goal: "1: fix src/parser.js, 2: update src/ directory and test/parser.test.js, 3: update docs/guide.md",
  });
  assert.equal(autoPlan.pieces.length, 3);
  assert.equal(autoPlan.hasFileConflicts, true);
  assert.equal(autoPlan.fileConflicts.length, 1);
  assert.equal(autoPlan.fileConflicts[0].resolution, "serialized");
  assert.ok(autoPlan.pieces[1].dependsOn.includes("piece-1"));
  for (const p of autoPlan.pieces) {
    assert.doesNotMatch(p.task, /\b(?:as a|persona|reviewer agent|planner agent)\b/i);
  }

  const flagged = detectAndResolveFileConflicts(
    [
      { id: "a", title: "A", task: "Edit parser", agentId: "local", expectedFiles: ["./src/parser.js"], dependsOn: [] },
      { id: "b", title: "B", task: "Also edit src", agentId: "codex", expectedFiles: ["src/"], dependsOn: [] },
    ],
    { autoSerialize: false },
  );
  assert.equal(flagged.hasFileConflicts, true);
  assert.equal(flagged.fileConflicts[0].resolution, "flagged");
  assert.equal(flagged.pieces[0].hasFileConflict, true);
  assert.equal(flagged.pieces[1].hasFileConflict, true);
  assert.deepEqual(flagged.pieces[1].dependsOn, []);
});

test("team-scheduler enforces max 3 total and max 1 local concurrency caps while allowing cloud pieces in parallel", async () => {
  const scheduler = createTeamScheduler({ maxConcurrent: 3, maxLocalConcurrent: 1 });
  let runningTotal = 0;
  let runningLocal = 0;
  let peakTotal = 0;
  let peakLocal = 0;

  const pieces = [
    { id: "l1", title: "Local 1", task: "t1", agentId: "local", agentKind: "local", dependsOn: [] },
    { id: "l2", title: "Local 2", task: "t2", agentId: "local", agentKind: "local", dependsOn: [] },
    { id: "l3", title: "Local 3", task: "t3", agentId: "local", agentKind: "local", dependsOn: [] },
    { id: "c1", title: "Cloud 1", task: "t4", agentId: "claude-code", agentKind: "cloud", dependsOn: [] },
    { id: "c2", title: "Cloud 2", task: "t5", agentId: "codex", agentKind: "cloud", dependsOn: [] },
    { id: "c3", title: "Cloud 3", task: "t6", agentId: "claude-code", agentKind: "cloud", dependsOn: ["c1"] },
  ];

  const handle = scheduler.start(pieces, async (piece) => {
    runningTotal += 1;
    if (piece.agentKind === "local") runningLocal += 1;
    peakTotal = Math.max(peakTotal, runningTotal);
    peakLocal = Math.max(peakLocal, runningLocal);
    assert.ok(runningTotal <= 3, `runningTotal exceeded 3: ${runningTotal}`);
    assert.ok(runningLocal <= 1, `runningLocal exceeded 1: ${runningLocal}`);

    await new Promise((r) => setTimeout(r, 25));

    runningTotal -= 1;
    if (piece.agentKind === "local") runningLocal -= 1;
    return { ok: true };
  });

  const result = await handle.promise;
  assert.equal(peakLocal, 1);
  assert.equal(peakTotal, 3);
  assert.equal(result.stats.peakLocalConcurrent, 1);
  assert.equal(result.stats.peakTotalConcurrent, 3);
  assert.ok(result.pieces.every((p) => p.status === "completed"));
});

test("team-coordinator requires plan approval, supports pre-approval edits, preserves cloud consent, and leaves real branch untouched", async (t) => {
  const ctx = makeTempRepo();
  t.after(ctx.cleanup);

  let localCalls = 0;
  let cloudCalls = 0;
  const zedIntegration = createEditorIntegrations({ snapshotsDir: ctx.snapshotsDir });
  const agentActivity = createAgentActivity();

  const hub = createCodingHub({
    worktreeRoot: ctx.worktreeRoot,
    preferencesFilePath: ctx.prefsFile,
    zedIntegration,
    agentActivity,
    snapshotStore: createSnapshotStore({ dataDir: ctx.snapshotsDir }),
    localRunner: async ({ task, worktreePath }) => {
      localCalls += 1;
      if (task.includes("parser")) {
        fs.writeFileSync(path.join(worktreePath, "src", "parser.js"), "exports.parse = () => ({ ok: true });\n", "utf8");
      }
      return { ok: true, summary: "Local piece done" };
    },
    claudeCodeAvailableFn: async () => null,
    claudeRunner: async (task, tools) => {
      cloudCalls += 1;
      await tools.executeTool("coding_hub__write_file", {
        path: "docs/guide.md",
        content: `# Guide\n\nUpdated for ${task}\n`,
      });
      return { content: "Claude piece done", rounds: 1 };
    },
  });

  const coordinator = createTeamCoordinator({ codingHub: hub });
  const team = await coordinator.proposePlan({
    goal: "Fix parser and update docs",
    projectPath: ctx.repoPath,
    pieces: [
      { id: "p1", title: "Fix parser", task: "Fix src/parser.js", agentId: "local", expectedFiles: ["src/parser.js"] },
      { id: "p2", title: "Remove me", task: "Temp step", agentId: "local", expectedFiles: ["src/formatter.js"] },
    ],
  });

  assert.equal(team.status, "awaiting_plan_approval");
  assert.equal(localCalls, 0);
  assert.equal(cloudCalls, 0);

  // Edit plan before approval: remove p2, add p3 on claude-code, and add p4 overlapping src/parser.js
  const updated = coordinator.updatePlan(team.id, {
    pieces: [
      { id: "p1", title: "Fix parser", task: "Fix parser logic", agentId: "local", expectedFiles: ["./src\\parser.js"] },
      { id: "p3", title: "Update docs", task: "Update docs/guide.md", agentId: "claude-code", expectedFiles: ["docs/guide.md"] },
      { id: "p4", title: "Add tests", task: "Verify parser output", agentId: "local", expectedFiles: ["src/"] },
    ],
  });
  assert.equal(updated.pieces.length, 3);
  assert.equal(updated.hasFileConflicts, true);
  assert.ok(updated.pieces.find((p) => p.id === "p4").dependsOn.includes("p1"));

  // Approving without cloud agent consent pauses in awaiting_cloud_approval with zero executions
  const unconsented = await coordinator.approvePlan(team.id, {});
  assert.equal(unconsented.status, "awaiting_cloud_approval");
  assert.deepEqual(unconsented.unapprovedCloudAgents, ["claude-code"]);
  assert.equal(localCalls, 0);
  assert.equal(cloudCalls, 0);

  // Approving with explicit cloud consent runs all pieces and generates one combinedReview
  const completed = await coordinator.approvePlan(team.id, {
    approvedCloudAgents: ["claude-code"],
  });
  assert.equal(completed.status, "completed");
  assert.equal(localCalls, 2);
  assert.equal(cloudCalls, 1);
  assert.equal(completed.completionCheck.verified, true);
  assert.equal(completed.combinedReview.status, "ready_for_review");
  assert.equal(completed.combinedReview.realBranchUntouched, true);
  assert.equal(completed.combinedReview.succeededPieces.length, 3);
  assert.equal(completed.combinedReview.failedPieces.length, 0);
  assert.ok(completed.combinedReview.proposals.length >= 2);

  // Real repo branch remains untouched before proposal approval!
  assert.match(fs.readFileSync(path.join(ctx.repoPath, "src", "parser.js"), "utf8"), /=> null/);
  assert.equal(git(ctx.repoPath, "status", "--porcelain"), "");
});

test("failure isolation & live stop/redirect: failed or stopped piece does not sink siblings, agentActivity exposes pieces, and combinedReview marks failures", async (t) => {
  const ctx = makeTempRepo();
  t.after(ctx.cleanup);

  const zedIntegration = createEditorIntegrations({ snapshotsDir: ctx.snapshotsDir });
  const agentActivity = createAgentActivity();
  const stopGate = deferred();
  const redirectGate = deferred();
  const observedTasks = [];
  let sawLiveActivity = null;

  const customAdapters = [
    {
      id: "cloud-a",
      name: "Cloud A",
      kind: "cloud",
      isAvailable: async () => true,
      run: async ({ task, worktreePath, signal }) => {
        if (task.includes("STOP_ME")) {
          await new Promise((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener("abort", resolve, { once: true });
          });
          return { ok: false, cancelled: true, error: "Cancelled" };
        }
        if (task.includes("FAIL_ME")) {
          throw new Error("Simulated piece crash");
        }
        fs.writeFileSync(path.join(worktreePath, "src", "formatter.js"), "exports.fmt = (x) => `[${x}]`;\n", "utf8");
        return { ok: true, summary: "Cloud A succeeded" };
      },
    },
    {
      id: "cloud-b",
      name: "Cloud B",
      kind: "cloud",
      isAvailable: async () => true,
      run: async ({ task, worktreePath, signal }) => {
        observedTasks.push(task);
        if (!task.includes("use JSON")) {
          sawLiveActivity = agentActivity.list();
          redirectGate.resolve();
          await new Promise((resolve) => {
            if (signal.aborted) return resolve();
            signal.addEventListener("abort", resolve, { once: true });
          });
          return { ok: false, cancelled: true };
        }
        fs.writeFileSync(path.join(worktreePath, "docs", "guide.md"), "# Guide JSON\n", "utf8");
        stopGate.resolve();
        return { ok: true, summary: "Cloud B finished with JSON guidance" };
      },
    },
  ];

  const hub = createCodingHub({
    worktreeRoot: ctx.worktreeRoot,
    preferencesFilePath: ctx.prefsFile,
    zedIntegration,
    agentActivity,
    adapters: customAdapters,
  });

  const coordinator = createTeamCoordinator({ codingHub: hub });
  const team = await coordinator.proposePlan({
    goal: "Run parallel pieces with failure isolation and steering",
    projectPath: ctx.repoPath,
    pieces: [
      { id: "ok-piece", title: "Fix formatter", task: "Update formatter", agentId: "cloud-a", expectedFiles: ["src/formatter.js"] },
      { id: "fail-piece", title: "Failing piece", task: "FAIL_ME", agentId: "cloud-a", expectedFiles: ["src/parser.js"] },
      { id: "stop-piece", title: "Stoppable piece", task: "STOP_ME", agentId: "cloud-a", expectedFiles: ["test/parser.test.js"] },
      { id: "steer-piece", title: "Steerable piece", task: "Update guide", agentId: "cloud-b", expectedFiles: ["docs/guide.md"] },
    ],
  });

  await coordinator.approvePlan(team.id, {
    approvedCloudAgents: ["cloud-a", "cloud-b"],
    background: true,
  });

  await redirectGate.promise;
  assert.ok(sawLiveActivity.some((r) => r.teamId === team.id && r.title && r.agentId));

  await coordinator.redirectPiece(team.id, "steer-piece", "use JSON examples");
  await coordinator.stopPiece(team.id, "stop-piece");

  // Wait until background run settles
  while (coordinator.getTeam(team.id).status === "running") {
    await new Promise((r) => setTimeout(r, 15));
  }

  const done = coordinator.getTeam(team.id);
  assert.equal(done.status, "partial");
  assert.equal(done.combinedReview.status, "partial_review");
  assert.equal(done.combinedReview.succeededPieces.length, 2);
  assert.equal(done.combinedReview.failedPieces.length, 1);
  assert.equal(done.combinedReview.failedPieces[0].id, "fail-piece");
  assert.equal(done.combinedReview.stoppedPieces.length, 1);
  assert.equal(done.combinedReview.stoppedPieces[0].id, "stop-piece");
  assert.equal(done.combinedReview.completionCheck.verified, false);
  assert.ok(done.combinedReview.completionCheck.missing.some((m) => m.includes("fail-piece")));
  assert.ok(done.combinedReview.completionCheck.missing.some((m) => m.includes("stop-piece")));
  assert.ok(observedTasks.some((t) => t.includes("use JSON examples")));
  assert.equal(done.combinedReview.proposals.length, 2);
  assert.equal(agentActivity.list().length, 0);
});

test("HTTP /coding-hub/teams* routes enforce admin auth, block satellites with 403, validate params, and execute end-to-end", async (t) => {
  const repoCtx = makeTempRepo();
  t.after(repoCtx.cleanup);

  const priorToken = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = "team-admin-token";

  const deps = makeFakeAppDeps({
    codingHubLocalRunner: async ({ worktreePath }) => {
      fs.writeFileSync(path.join(worktreePath, "src", "parser.js"), "exports.parse = () => 42;\n", "utf8");
      return { ok: true, summary: "Local piece done" };
    },
    claudeCodeAvailableFn: async () => null,
    codingHubClaudeRunner: async (_task, tools) => {
      await tools.executeTool("coding_hub__write_file", {
        path: "docs/guide.md",
        content: "# Updated via HTTP team\n",
      });
      return { content: "Cloud piece done", rounds: 1 };
    },
  });
  t.after(() => {
    deps.cleanup();
    if (priorToken === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = priorToken;
  });

  const app = createApp(deps);
  const adminHeaders = {
    "x-admin-token": "team-admin-token",
    "content-type": "application/json",
  };

  await withServer(app, async (baseUrl) => {
    // 1. Unauthenticated -> 401
    assert.equal((await fetch(`${baseUrl}/coding-hub/teams`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/coding-hub/teams`, { method: "POST" })).status, 401);

    // 2. Satellite paired token -> 403 Forbidden on every /coding-hub/teams* route
    const pairReq = await fetch(`${baseUrl}/mobile/pair/request`, {
      method: "POST",
      headers: { "x-admin-token": "team-admin-token" },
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
      ["POST", "/coding-hub/teams"],
      ["GET", "/coding-hub/teams"],
      ["GET", "/coding-hub/teams/t1"],
      ["PATCH", "/coding-hub/teams/t1/plan"],
      ["POST", "/coding-hub/teams/t1/approve"],
      ["POST", "/coding-hub/teams/t1/pieces/p1/stop"],
      ["POST", "/coding-hub/teams/t1/pieces/p1/redirect"],
      ["POST", "/coding-hub/teams/t1/cancel"],
    ]) {
      const res = await fetch(`${baseUrl}${routePath}`, { method, headers: satHeaders });
      assert.equal(res.status, 403, `${method} ${routePath} must return 403 for satellite`);
    }

    // 3. Path traversal rejection & param validation
    const badProjectRes = await fetch(`${baseUrl}/coding-hub/teams`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ goal: "Test", projectPath: "../outside" }),
    });
    assert.equal(badProjectRes.status, 400);

    assert.equal(
      (await fetch(`${baseUrl}/coding-hub/teams/${encodeURIComponent("../bad")}`, { headers: adminHeaders })).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/coding-hub/teams/t1/pieces/${encodeURIComponent("bad/id")}/stop`, {
          method: "POST",
          headers: adminHeaders,
        })
      ).status,
      400,
    );
    assert.equal(
      (await fetch(`${baseUrl}/coding-hub/teams/nonexistent-id`, { headers: adminHeaders })).status,
      404,
    );

    // 4. Propose plan -> update plan -> approve -> combinedReview
    const createRes = await fetch(`${baseUrl}/coding-hub/teams`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        goal: "1: fix src/parser.js, 2: update docs/guide.md",
        projectPath: repoCtx.repoPath,
      }),
    });
    assert.equal(createRes.status, 201);
    const createdTeam = (await createRes.json()).team;
    assert.equal(createdTeam.status, "awaiting_plan_approval");

    const patchRes = await fetch(`${baseUrl}/coding-hub/teams/${createdTeam.id}/plan`, {
      method: "PATCH",
      headers: adminHeaders,
      body: JSON.stringify({
        pieces: [
          { id: "p1", title: "Fix parser", task: "Fix src/parser.js", agentId: "local", expectedFiles: ["src/parser.js"] },
          { id: "p2", title: "Docs", task: "Update docs/guide.md", agentId: "claude-code", expectedFiles: ["docs/guide.md"] },
        ],
      }),
    });
    assert.equal(patchRes.status, 200);

    // Without cloud approval -> 202 awaiting_cloud_approval
    const unconsentedRes = await fetch(`${baseUrl}/coding-hub/teams/${createdTeam.id}/approve`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(unconsentedRes.status, 202);
    assert.equal((await unconsentedRes.json()).team.status, "awaiting_cloud_approval");

    // With cloud approval -> 200 completed with combinedReview
    const approveRes = await fetch(`${baseUrl}/coding-hub/teams/${createdTeam.id}/approve`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ approvedCloudAgents: ["claude-code"] }),
    });
    assert.equal(approveRes.status, 200);
    const completedTeam = (await approveRes.json()).team;
    assert.equal(completedTeam.status, "completed");
    assert.equal(completedTeam.combinedReview.status, "ready_for_review");
    assert.equal(completedTeam.combinedReview.proposals.length, 2);

    const listRes = await fetch(`${baseUrl}/coding-hub/teams`, { headers: adminHeaders });
    assert.equal(listRes.status, 200);
    assert.ok((await listRes.json()).teams.some((x) => x.id === createdTeam.id));
  });
});
