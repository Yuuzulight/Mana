// #1124: GET /background-tasks and its cancel, with a fake per source.
const assert = require("node:assert/strict");
const express = require("express");
const http = require("node:http");
const test = require("node:test");

const {
  backgroundTasksCapability,
  cancelBackgroundTask,
  etaSeconds,
  listBackgroundTasks,
  backgroundTaskTranscript,
} = require("../capabilities/background-tasks-capability");

const MIN = 60 * 1000;
const NOW = new Date(2026, 9, 1, 12, 0).getTime();

function fakeSources(overrides = {}) {
  const calls = [];
  const jobs = [
    { id: "r1", jobType: "reminder", name: "Raid", enabled: true, createdAt: NOW - 30 * MIN, lastRunAt: null, nextRunAt: NOW + 10 * MIN },
    { id: "c1", jobType: "agent", name: "Daily summary", enabled: false, createdAt: NOW - MIN, lastRunAt: null, nextRunAt: NOW + MIN, lastError: "boom" },
  ];
  const researchJobs = new Map([
    ["j1", { id: "j1", question: "GPUs", status: "running", cancelRequested: false, startedAt: new Date(NOW - MIN).toISOString(), progress: { step: "reading", label: "Reading source 2 of 8...", index: 2, total: 8 } }],
    ["j2", { id: "j2", question: "Tea", status: "running", cancelRequested: false, startedAt: new Date(NOW).toISOString(), progress: { step: "planning", label: "Planning..." } }],
  ]);
  const sources = {
    now: () => NOW,
    isGaming: () => false,
    cron: () => ({
      listJobs: () => jobs,
      removeJob: (id) => {
        calls.push(["removeJob", id]);
        return true;
      },
    }),
    heartbeat: () => ({
      listChecks: () => [
        { id: "h1", text: "check disk space", approved: true, nextRunAt: NOW + 5 * MIN, lastError: null, awaitingApproval: false },
        { id: "h2", text: "check mail", approved: false, nextRunAt: 0, lastError: null, awaitingApproval: true },
      ],
    }),
    heartbeatEnabled: () => true,
    proactive: { listHeld: () => [{ reason: "dream-insight", title: "Dream Mode", text: "A thought", urgent: false, expiresAt: NOW + MIN }] },
    briefing: { status: () => ({ enabled: true, time: "18:30", lastDay: "", running: false }) },
    dreamMode: () => ({ everyMs: 60 * MIN, scheduledAt: NOW - 90 * MIN, runningSince: null }),
    embeddings: { status: () => ({ running: true, total: 110, processed: 35, startProcessed: 10, startedAt: NOW - MIN, remaining: 75, lastError: null }) },
    memoryVault: () => ({ vaultDir: "D:\\Vault", notes: 12, error: null }),
    researchJobs,
    selfWork: () => ({
      status: () => ({ state: "running", issue: 7, title: "Fix add", startedAt: new Date(NOW - 2 * MIN).toISOString(), step: "Working on it", round: 5, maxRounds: 20 }),
      stop: () => {
        calls.push(["selfWork.stop"]);
        return true;
      },
    }),
    agentActivity: {
      list: () => [{ id: "3", elapsedMs: 4000, tool: "web__search", toolCount: 1, stopping: false }],
      stop: (id) => {
        calls.push(["agent.stop", id]);
        return id === "3";
      },
    },
    llama: { getStatus: () => ({ loading: { model: "D:\\models\\qwen.gguf", since: NOW - 3000 } }) },
    llamaBuilds: { getStatus: () => ({ job: { state: "running", tag: "b9000", step: "Downloading x.zip", error: null, download: { done: 100, total: 400, since: NOW - 10000 } } }) },
    fishWarmup: () => "warming",
    ...overrides,
  };
  return { sources, calls, researchJobs };
}

const byId = (tasks) => Object.fromEntries(tasks.map((t) => [t.id, t]));

test("every source's state becomes a task", () => {
  const tasks = byId(listBackgroundTasks(fakeSources().sources));

  assert.deepEqual(tasks["reminder:r1"], {
    id: "reminder:r1",
    kind: "reminder",
    title: "Raid",
    status: "scheduled",
    nextRunAt: new Date(NOW + 10 * MIN).toISOString(),
    // Its countdown: 30 of 40 minutes gone.
    progress: { done: 30 * MIN, total: 40 * MIN, unit: "ms" },
    canCancel: true,
    canStop: true,
  });
  assert.equal(tasks["cron:c1"].status, "paused");
  assert.equal(tasks["cron:c1"].progress, undefined);
  assert.match(tasks["cron:c1"].detail, /boom/);

  assert.equal(tasks["heartbeat:h1"].status, "scheduled");
  assert.equal(tasks["heartbeat:h2"].status, "waiting");
  assert.equal(tasks["heartbeat:h2"].nextRunAt, undefined);
  assert.equal(tasks["proactive:dream-insight:" + (NOW + MIN)].status, "waiting");

  assert.equal(tasks.briefing.status, "scheduled");
  assert.equal(tasks.briefing.nextRunAt, new Date(2026, 9, 1, 18, 30).toISOString());
  // Started 90 min ago, every 60: the next tick is 30 min away.
  assert.equal(tasks["dream-mode"].nextRunAt, new Date(NOW + 30 * MIN).toISOString());

  // This run: 25 of 100 files in a minute, so about 3 minutes left.
  assert.deepEqual(tasks["retriever-embeddings"].progress, { done: 25, total: 100, unit: "files" });
  assert.equal(tasks["retriever-embeddings"].etaSeconds, 180);
  assert.equal(tasks["memory-vault"].status, "waiting");

  assert.deepEqual(tasks["research:j1"].progress, { done: 2, total: 8, unit: "sources" });
  assert.equal(tasks["research:j1"].title, "Research: GPUs");
  assert.equal(tasks["research:j1"].canCancel, true);

  assert.deepEqual(tasks["self-work"].progress, { done: 5, total: 20, unit: "rounds" });
  assert.equal(tasks["self-work"].title, "#7: Fix add");
  assert.equal(tasks["agent:3"].detail, "Using web__search");
  assert.equal(tasks["agent:3"].startedAt, new Date(NOW - 4000).toISOString());

  assert.equal(tasks["llama-load"].title, "Loading qwen.gguf");
  // 100 of 400 bytes in 10 s: 30 s left.
  assert.deepEqual(tasks["llama-update"].progress, { done: 100, total: 400, unit: "bytes" });
  assert.equal(tasks["llama-update"].etaSeconds, 30);
  assert.equal(tasks["fish-warmup"].status, "running");
});

test("no made-up percentages: unmeasured work has no progress and no ETA", () => {
  const { sources } = fakeSources({
    llamaBuilds: { getStatus: () => ({ job: { state: "running", step: "Downloading x.zip", download: { done: 100, total: null, since: NOW - 1000 } } }) },
  });
  const tasks = byId(listBackgroundTasks(sources));
  for (const id of ["research:j2", "llama-load", "llama-update", "fish-warmup", "agent:3"]) {
    assert.equal(tasks[id].status, "running", id);
    assert.equal(tasks[id].progress, undefined, id);
    assert.equal(tasks[id].etaSeconds, undefined, id);
  }
  // Rounds are out of a cap she may finish under, so no ETA from them.
  assert.equal(tasks["self-work"].etaSeconds, undefined);
});

test("ETA is elapsed / fraction done, and only once something is measured", () => {
  assert.equal(etaSeconds(0, 25, 100, 60000), 180);
  assert.equal(etaSeconds(0, 0, 100, 60000), undefined);
  assert.equal(etaSeconds(0, 100, 100, 60000), undefined);
  assert.equal(etaSeconds(60000, 10, 100, 60000), undefined);
});

test("briefing: done today means tomorrow; past its time means waiting for me", () => {
  const today = new Date(NOW).toDateString();
  const at = (st) => byId(listBackgroundTasks({ now: () => NOW, briefing: { status: () => st } })).briefing;
  assert.equal(at({ enabled: true, time: "08:00", lastDay: today }).nextRunAt, new Date(2026, 9, 2, 8, 0).toISOString());
  assert.equal(at({ enabled: true, time: "08:00", lastDay: "" }).status, "waiting");
  assert.equal(at({ enabled: false, time: "08:00", lastDay: "" }), undefined);
});

test("gaming pauses heartbeat checks and dream mode", () => {
  const tasks = byId(listBackgroundTasks(fakeSources({ isGaming: () => true }).sources));
  assert.equal(tasks["heartbeat:h1"].status, "paused");
  assert.equal(tasks["dream-mode"].status, "paused");
});

test("a source that throws is left out, not the whole list", () => {
  const { sources } = fakeSources({
    proactive: {
      listHeld: () => {
        throw new Error("broken");
      },
    },
  });
  const tasks = listBackgroundTasks(sources);
  assert.ok(tasks.some((t) => t.id === "reminder:r1"));
  assert.ok(!tasks.some((t) => t.kind === "proactive"));
});

test("cancel goes to each source's own stop, and nowhere else", () => {
  const { sources, calls, researchJobs } = fakeSources();
  assert.equal(cancelBackgroundTask(sources, "reminder:r1"), true);
  assert.equal(cancelBackgroundTask(sources, "cron:r1"), null, "a reminder isn't a cron job");
  assert.equal(cancelBackgroundTask(sources, "research:j1"), true);
  assert.equal(researchJobs.get("j1").cancelRequested, true);
  assert.equal(cancelBackgroundTask(sources, "research:j1"), false, "already cancelling");
  assert.equal(cancelBackgroundTask(sources, "self-work"), true);
  assert.equal(cancelBackgroundTask(sources, "agent:3"), true);
  assert.equal(cancelBackgroundTask(sources, "agent:9"), null);
  // Listed, but with no stop of their own.
  assert.equal(cancelBackgroundTask(sources, "heartbeat:h1"), false);
  assert.equal(cancelBackgroundTask(sources, "llama-load"), false);
  assert.equal(cancelBackgroundTask(sources, "nope"), null);
  assert.deepEqual(calls, [["removeJob", "r1"], ["selfWork.stop"], ["agent.stop", "3"], ["agent.stop", "9"]]);
});

async function withApp(sources, fn) {
  const app = express();
  app.use(express.json());
  backgroundTasksCapability.registerRoutes(app, {
    backgroundTaskSources: sources,
    checkAdminAuth: (req, res) => {
      if (req.headers["x-admin-key"] === "k") return true;
      res.status(401).json({ error: "unauthorized" });
      return false;
    },
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("routes need the admin key; cancel answers 404 / 409 / 200", async () => {
  const { sources } = fakeSources();
  await withApp(sources, async (base) => {
    const key = { "x-admin-key": "k" };
    assert.equal((await fetch(`${base}/background-tasks`)).status, 401);
    assert.equal((await fetch(`${base}/background-tasks/reminder:r1/cancel`, { method: "POST" })).status, 401);
    const list = await (await fetch(`${base}/background-tasks`, { headers: key })).json();
    assert.ok(list.tasks.some((t) => t.id === "self-work"));
    const cancel = (id) => fetch(`${base}/background-tasks/${encodeURIComponent(id)}/cancel`, { method: "POST", headers: key });
    assert.equal((await cancel("reminder:r1")).status, 200);
    assert.equal((await cancel("heartbeat:h1")).status, 409);
    assert.equal((await cancel("nope")).status, 404);
  });
});

// #1318
test("agent and self-work tasks carry model, tokens, tool uses, the current action and a transcript", () => {
  const { createAgentActivity } = require("../agent-activity");
  let t = NOW;
  const agentActivity = createAgentActivity({ now: () => t });
  const done = agentActivity.start({ model: "Qwen3.5-9B" });
  agentActivity.toolStarted(done, "dc__write_file", { kind: "file_create", description: "Create x.js" });
  agentActivity.toolEnded(done, "dc__write_file", { tokens: 900 });
  agentActivity.finish(done);
  const live = agentActivity.start({ model: "Qwen3.5-9B" });
  agentActivity.toolStarted(live, "dc__start_process", { kind: "command", description: "Run a command" });
  t += 5000;
  const { sources } = fakeSources({
    agentActivity,
    selfWork: () => ({
      status: () => ({
        state: "running", issue: 7, title: "Fix add", startedAt: new Date(NOW).toISOString(), step: "Running the tests in C:\\Users\\me\\work",
        round: 1, maxRounds: 20, log: [{ at: "2026-10-03T00:00:00.000Z", text: "Read the issue" }, { at: "2026-10-03T00:01:00.000Z", text: "Run **tests**" }],
      }),
    }),
  });
  const tasks = byId(listBackgroundTasks(sources));
  const running = tasks[`agent:${live.id}`];
  assert.equal(running.status, "running");
  assert.equal(running.model, "Qwen3.5-9B");
  assert.equal(running.toolUses, 1);
  assert.equal(running.currentAction, "Run a command");
  assert.equal(running.canStop, true);
  assert.equal(running.transcriptUrl, `/background-tasks/agent%3A${live.id}/transcript`);
  const finished = tasks[`agent:${done.id}`];
  assert.equal(finished.status, "done");
  assert.equal(finished.tokens, 900);
  assert.equal(finished.currentAction, undefined);
  assert.equal(finished.canStop, false);

  assert.doesNotMatch(tasks["self-work"].currentAction, /Users/);
  assert.equal(tasks["self-work"].toolUses, 2);
  assert.equal(tasks["research:j1"].transcriptUrl, undefined);

  assert.deepEqual(backgroundTaskTranscript(sources, `agent:${done.id}`).steps.map((s) => s.description), ["Create x.js"]);
  const selfWork = backgroundTaskTranscript(sources, "self-work");
  assert.equal(selfWork.title, "#7: Fix add");
  assert.deepEqual(selfWork.steps.map((s) => [s.description, s.status, s.endedAt]), [
    ["Read the issue", "done", "2026-10-03T00:01:00.000Z"],
    ["Run tests", "running", null],
  ]);
  assert.equal(backgroundTaskTranscript(sources, "research:j1"), null);
  assert.equal(backgroundTaskTranscript(sources, "agent:999"), null);
});

// #1541: deep research's stages as a checklist, ended runs included.
test("research stages become a checklist that marks where it stopped", () => {
  const { researchSteps } = require("../capabilities/background-tasks-capability");
  const statuses = (job) => researchSteps(job).map((s) => s.status);
  assert.deepEqual(statuses({ status: "running", progress: { step: "planning" } }), ["in_progress", "pending", "pending", "pending"]);
  assert.deepEqual(statuses({ status: "running", progress: { step: "reading" } }), ["done", "done", "in_progress", "pending"]);
  assert.deepEqual(statuses({ status: "running", progress: { step: "reflecting" } }), ["done", "done", "done", "in_progress"]);
  assert.deepEqual(statuses({ status: "done", progress: { step: "done" } }), ["done", "done", "done", "done"]);
  assert.deepEqual(statuses({ status: "error", progress: { step: "searching" } }), ["done", "failed", "pending", "pending"]);
  assert.deepEqual(statuses({ status: "cancelled", progress: { step: "reading" } }), ["done", "done", "skipped", "skipped"]);
  const listed = listBackgroundTasks(fakeSources()).find((t) => t.id === "research:j1");
  assert.deepEqual(listed.steps.map((s) => s.title), ["Plan the searches", "Search the web", "Read the sources", "Write the report"]);
});

test("an agent run carries its own published plan as steps", () => {
  const plan = [{ title: "Read the logs", status: "done" }, { title: "Fix the test", status: "in_progress" }];
  const agentActivity = {
    list: () => [{ id: "run1", startedAt: new Date(NOW - MIN).toISOString(), toolCount: 2, description: "Fixing" }],
    listRecent: () => [],
    planSteps: (id) => (id === "run1" ? plan : null),
  };
  const task = listBackgroundTasks({ now: () => NOW, agentActivity }).find((t) => t.id === "agent:run1");
  assert.deepEqual(task.steps, plan);
  const none = listBackgroundTasks({ now: () => NOW, agentActivity: { ...agentActivity, planSteps: () => [] } }).find((t) => t.id === "agent:run1");
  assert.equal(none.steps, undefined);
});

// #1569: jobs started outside Mana, and the pushed list.
const { createExternalTasks, createTaskPush } = require("../capabilities/background-tasks-capability");

test("outside jobs: report, progress, ending, a dead pid, going silent, and a cooperative stop", () => {
  let t = NOW;
  const alive = new Set([111]);
  const ext = createExternalTasks({ now: () => t, isAlive: (pid) => alive.has(pid) });
  assert.equal(ext.report("a", {}), "title is required");
  ext.report("a", { title: "Arcana gate", pid: 111, cancellable: true, progress: { done: 0, total: 4, unit: "jobs" } });
  ext.report("b", { title: "Merge watcher", steps: [{ title: "CI", status: "in_progress" }, { title: "" }, { title: "Merge", status: "bogus" }] });
  t += MIN;
  ext.report("a", { progress: { done: 1, total: 4, unit: "jobs" }, currentAction: "wikipedia - search" });
  let [a, b] = ext.list();
  assert.equal(a.id, "external:a");
  assert.equal(a.kind, "external");
  assert.equal(a.status, "running");
  assert.deepEqual(a.progress, { done: 1, total: 4, unit: "jobs" });
  assert.equal(a.etaSeconds, 180);
  assert.equal(a.currentAction, "wikipedia - search");
  assert.equal(a.canCancel, true);
  assert.deepEqual(b.steps, [{ title: "CI", status: "in_progress" }, { title: "Merge", status: "pending" }]);
  assert.equal(b.canCancel, false);

  // Stop: asked once, the reporter hears it, Mana never kills it.
  assert.equal(ext.cancel("b"), false);
  assert.equal(ext.cancel("a"), true);
  assert.equal(ext.cancel("a"), false);
  assert.equal(ext.cancel("nope"), null);
  assert.equal(ext.report("a", {}).cancelRequested, true);
  assert.equal(ext.list()[0].detail, "Stopping...");

  // Its process is gone: failed. No pid and silent too long: failed.
  alive.delete(111);
  t += 11 * MIN;
  [a, b] = ext.list();
  assert.equal(a.status, "failed");
  assert.equal(a.detail, "Its process exited without finishing");
  assert.equal(b.status, "failed");
  assert.equal(b.detail, "Stopped reporting");
  assert.equal(a.canCancel, false);

  // A clean finish keeps its own detail, then drops out after an hour.
  ext.report("c", { title: "Bench", status: "done", detail: "40/40" });
  assert.equal(ext.list().find((x) => x.id === "external:c").detail, "40/40");
  t += 61 * MIN;
  assert.deepEqual(ext.list(), []);
});

test("the push sends on a real change or the periodic refresh, not on clock-only ticks", () => {
  let t = NOW;
  let tasks = [{ id: "cron:1", status: "scheduled", progress: { done: 1, total: 10, unit: "ms" } }];
  const push = createTaskPush(() => tasks, { now: () => t, checkMs: 60 * MIN, refreshMs: 15000 });
  const sent = [];
  const res = { write: (line) => sent.push(JSON.parse(line)) };
  push.add(res);
  assert.equal(sent.length, 1);
  tasks = [{ id: "cron:1", status: "scheduled", progress: { done: 2, total: 10, unit: "ms" } }];
  t += 1000;
  push.check();
  assert.equal(sent.length, 1); // only the countdown moved
  tasks = [...tasks, { id: "research:j", status: "running", etaSeconds: 30 }];
  push.check();
  assert.equal(sent.length, 2);
  tasks = [tasks[0], { ...tasks[1], etaSeconds: 29 }];
  push.check();
  assert.equal(sent.length, 2);
  t += 15000;
  push.check();
  assert.equal(sent.length, 3); // the refresh
  assert.equal(sent[2].tasks[1].etaSeconds, 29);
  push.remove(res);
});

test("POST /background-tasks/external and the events stream", async () => {
  const { sources } = fakeSources({ externalTasks: createExternalTasks({ now: () => NOW, isAlive: () => true }) });
  await withApp(sources, async (base) => {
    const key = { "x-admin-key": "k", "Content-Type": "application/json" };
    const post = (path, body, headers = key) => fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal((await post("/background-tasks/external/x", { title: "T" }, { "Content-Type": "application/json" })).status, 401);
    assert.equal((await post("/background-tasks/external/bad%20id", { title: "T" })).status, 400);
    assert.equal((await post("/background-tasks/external/x", {})).status, 400);
    const made = await (await post("/background-tasks/external", { title: "Bench", cancellable: true, pid: 5 })).json();
    assert.match(made.id, /^[\w-]{8}$/);
    assert.equal(made.taskId, `external:${made.id}`);

    assert.equal((await fetch(`${base}/background-tasks/events`)).status, 401);
    const ctl = new AbortController();
    const stream = await fetch(`${base}/background-tasks/events`, { headers: key, signal: ctl.signal });
    assert.equal(stream.headers.get("content-type"), "application/x-ndjson");
    const reader = stream.body.getReader();
    const first = JSON.parse(new TextDecoder().decode((await reader.read()).value).split("\n")[0]);
    assert.ok(first.tasks.some((task) => task.id === made.taskId && task.canCancel));

    // Stop from the rail, heard on the reporter's next update.
    assert.equal((await fetch(`${base}/background-tasks/${encodeURIComponent(made.taskId)}/cancel`, { method: "POST", headers: key })).status, 200);
    assert.equal((await (await post(`/background-tasks/external/${made.id}`, { progress: { done: 1, total: 2 } })).json()).cancelRequested, true);
    ctl.abort();
  });
});

test("tools/mana-task.js reports a job, its progress and its end, and never throws with Mana off", async () => {
  const ext = createExternalTasks({ now: () => NOW, isAlive: () => true });
  const app = express();
  app.use(express.json());
  backgroundTasksCapability.registerRoutes(app, {
    backgroundTaskSources: { externalTasks: ext },
    checkAdminAuth: (req, res) => req.headers["x-admin-token"] === "t" || (res.status(401).json({}), false),
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const modPath = require.resolve("../../tools/mana-task.js");
  const load = (url) => {
    delete require.cache[modPath];
    process.env.MANA_URL = url;
    process.env.ADMIN_TOKEN = "t";
    return require(modPath);
  };
  try {
    const { startManaTask } = load(`http://127.0.0.1:${server.address().port}`);
    const task = await startManaTask({ title: "Bench", total: 4, unit: "cases", cancellable: true, id: "bench-1" });
    assert.equal(await task.update({ done: 3, currentAction: "case 4" }), false);
    let [job] = ext.list();
    assert.equal(job.id, "external:bench-1");
    assert.deepEqual(job.progress, { done: 3, total: 4, unit: "cases" });
    assert.equal(job.currentAction, "case 4");
    ext.cancel("bench-1");
    assert.equal(await task.update({ done: 4 }), true);
    assert.equal(task.cancelRequested, true);
    await task.finish("4 of 4");
    [job] = ext.list();
    assert.equal(job.status, "done");
    assert.equal(job.detail, "4 of 4");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  // Mana off: nothing throws, the job carries on.
  const { startManaTask } = load("http://127.0.0.1:9");
  const task = await startManaTask({ title: "Offline" });
  assert.equal(await task.finish("ok"), false);
});
