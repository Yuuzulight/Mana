// #491: pause an autonomous run mid-task, step in, then hand it back with a note.
const assert = require("node:assert/strict");
const test = require("node:test");

const { createPauseGate, handoffMessage } = require("../utils/pause-gate");
const { runDeepResearch } = require("../tools/deep-research");
const { listBackgroundTasks, pauseBackgroundTask, cancelBackgroundTask } = require("../capabilities/background-tasks-capability");
const { pauseResearchJob } = require("../capabilities/deep-research-capability");

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("the gate holds a waiting loop until resume, and hands back the notes once", async () => {
  const gate = createPauseGate();
  assert.equal(await gate.wait(), null); // never paused: go straight on
  assert.equal(gate.pause(), true);
  assert.equal(gate.pause(), false);
  let got;
  gate.wait().then((note) => (got = note));
  await tick();
  assert.equal(got, undefined); // still held
  assert.equal(gate.resume("  I fixed the import myself  "), true);
  await tick();
  assert.equal(got, "I fixed the import myself");
  assert.equal(await gate.wait(), null); // the note isn't given twice

  gate.pause();
  gate.resume(); // a handoff with no note still says files may have changed
  assert.equal(await gate.wait(), "");
  assert.match(handoffMessage("", "Yuuzulight"), /^\[Yuuzulight paused you.*read a file again/);
});

test("release wakes a paused loop with no note, as stop does", async () => {
  const gate = createPauseGate();
  gate.pause();
  const waiting = gate.wait();
  gate.release();
  assert.equal(await waiting, "");
  assert.equal(gate.paused, false);
});

test("a paused research run waits between stages and its report takes the user's note", async () => {
  const gate = createPauseGate();
  const prompts = [];
  let searches = 0;
  gate.pause();
  const run = runDeepResearch("best local TTS", {
    maxSources: 1,
    searchWeb: async () => {
      searches++;
      return [{ title: "R", url: "https://example.com/1", snippet: "s" }];
    },
    fetchPage: async (url) => ({ url, title: "T", text: "text" }),
    synthesize: async (prompt) => {
      prompts.push(prompt);
      return "report [1]";
    },
    pauseGate: gate,
  });
  await tick();
  assert.equal(searches, 0); // held before its first search
  gate.resume("Also look at Kokoro, I've used it");
  const result = await run;
  assert.equal(searches, 1);
  assert.match(prompts[0], /Notes from the user, given mid-research[\s\S]*Kokoro/);
  assert.ok(result.report);
});

test("Background tasks: a research job can be paused, shows as paused, resumed or cancelled", async () => {
  const job = { id: "j1", question: "q", status: "running", cancelRequested: false, gate: createPauseGate(), progress: { step: "searching" } };
  const sources = { researchJobs: new Map([["j1", job]]) };
  let [task] = listBackgroundTasks(sources);
  assert.equal(task.canPause, true);
  assert.equal(task.paused, false);

  assert.equal(pauseBackgroundTask(sources, "research:j1"), true);
  assert.equal(pauseBackgroundTask(sources, "research:j1"), false); // already paused
  [task] = listBackgroundTasks(sources);
  assert.equal(task.status, "paused");
  assert.match(task.detail, /Paused for you/);

  assert.equal(pauseBackgroundTask(sources, "research:j1", { resume: true, note: "skip forums" }), true);
  assert.equal(await job.gate.wait(), "skip forums");

  pauseResearchJob(job);
  const held = job.gate.wait();
  assert.equal(cancelBackgroundTask(sources, "research:j1"), true);
  await held; // cancel wakes it so it can stop
  assert.equal(pauseBackgroundTask(sources, "research:nope"), null);
  assert.equal(pauseBackgroundTask(sources, "agent:a1"), null); // chat runs aren't handed over
});

test("Background tasks: self-work pause and resume go to its own pause/resume", () => {
  const calls = [];
  let paused = false;
  const selfWork = {
    status: () => ({ state: "running", issue: 491, title: "handoff", worktree: "D:/wt/mana-491", paused }),
    pause: () => (calls.push("pause"), (paused = true)),
    resume: (note) => (calls.push(`resume:${note}`), !(paused = false)),
  };
  const sources = { selfWork: () => selfWork };
  assert.equal(pauseBackgroundTask(sources, "self-work"), true);
  const [task] = listBackgroundTasks(sources);
  assert.equal(task.status, "paused");
  assert.match(task.detail, /D:\/wt\/mana-491/);
  assert.equal(pauseBackgroundTask(sources, "self-work", { resume: true, note: "done the UI" }), true);
  assert.deepEqual(calls, ["pause", "resume:done the UI"]);
});
