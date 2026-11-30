const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  TASK_STEPS_TOOL_NAME,
  SHOW_TASK_TOOL_NAME,
  MAX_STEPS,
  MAX_TITLE_CHARS,
  normalizeTaskSteps,
  isTaskStepsToolName,
  createTaskStepsToolSource,
} = require("../ai/task-steps-tool-source");
const { createAgentActivity } = require("../agent-activity");

describe("task-steps-tool-source", () => {
  it("normalizes titles, caps at MAX_STEPS, and coerces invalid statuses to pending", () => {
    const raw = [];
    for (let i = 0; i < MAX_STEPS + 4; i++) {
      raw.push({
        title: `  Step\n\t#${i + 1}   ${"x".repeat(MAX_TITLE_CHARS + 20)}`,
        status: i === 0 ? "done" : i === 1 ? "IN_PROGRESS" : i === 2 ? "bogus" : "pending",
      });
    }
    raw.unshift({ title: "   ", status: "done" });
    const normalized = normalizeTaskSteps(raw);
    assert.equal(normalized.length, MAX_STEPS);
    assert.equal(normalized[0].status, "done");
    assert.equal(normalized[1].status, "in_progress");
    assert.equal(normalized[2].status, "pending");
    assert.ok(!normalized[0].title.includes("\n"));
    assert.ok(normalized[0].title.length <= MAX_TITLE_CHARS);
  });

  it("identifies task_steps tool names and invokes onUpdate callback", async () => {
    assert.equal(isTaskStepsToolName(TASK_STEPS_TOOL_NAME), true);
    assert.equal(isTaskStepsToolName("expression__set"), false);

    let received = null;
    const source = createTaskStepsToolSource({
      onUpdate: (steps) => {
        received = steps;
      },
    });
    assert.equal(source.isKnownToolName(TASK_STEPS_TOOL_NAME), true);
    assert.equal(source.isKnownToolName("expression__set"), false);

    const schemas = source.listToolSchemas();
    assert.equal(schemas.length, 1);
    assert.equal(schemas[0].type, "function");
    assert.equal(schemas[0].function.name, TASK_STEPS_TOOL_NAME);

    const rawRes = await source.executeTool(TASK_STEPS_TOOL_NAME, {
      steps: [
        { title: "Add a 1-bar music intro before her voice", status: "in_progress" },
        { title: "Render final video and check it", status: "pending" },
      ],
    });
    const res = JSON.parse(rawRes);
    assert.deepEqual(res, {
      ok: true,
      count: 2,
      steps: [
        { title: "Add a 1-bar music intro before her voice", status: "in_progress" },
        { title: "Render final video and check it", status: "pending" },
      ],
    });
    assert.deepEqual(received, res.steps);

    await assert.rejects(() => source.executeTool(TASK_STEPS_TOOL_NAME, { steps: [] }));
  });

  it("tracks planSteps in agent-activity for both active and finished runs", () => {
    const activity = createAgentActivity();
    const run = activity.start({ model: "test-model" });
    activity.setPlanSteps(run, [
      { title: "Build crystal descent, particles and burst", status: "done" },
      { title: "Camera push-in to waist-up", status: "in_progress" },
    ]);
    assert.equal(activity.latestSteps().planSteps.length, 2);
    assert.equal(activity.planSteps(run.id)[1].status, "in_progress");

    activity.finish(run);
    assert.equal(activity.latestSteps().running, false);
    assert.equal(activity.latestSteps().planSteps.length, 2);
    assert.equal(activity.planSteps(run.id)[0].title, "Build crystal descent, particles and burst");
  });

  // #1541: pinning a live card for a background task.
  const TASKS = [
    { id: "research:j1", kind: "research", title: "Research: GPUs", status: "running" },
    { id: "self-work", kind: "self-work", title: "#12: fix it", status: "waiting" },
    { id: "agent:run1", kind: "agent", title: "Working on your message", status: "running" },
    { id: "reminder:r1", kind: "reminder", title: "Raid", status: "scheduled" },
  ];

  it("offers show_task only with something to pin, listing just those tasks", () => {
    const names = (src) => src.listToolSchemas().map((t) => t.function.name);
    assert.deepEqual(names(createTaskStepsToolSource({ listTasks: () => [] })), [TASK_STEPS_TOOL_NAME]);
    assert.deepEqual(names(createTaskStepsToolSource()), [TASK_STEPS_TOOL_NAME]);
    const schema = createTaskStepsToolSource({ listTasks: () => TASKS }).listToolSchemas()[1].function;
    assert.equal(schema.name, SHOW_TASK_TOOL_NAME);
    assert.deepEqual(schema.parameters.properties.task_id.enum, ["research:j1", "self-work"]);
    assert.match(schema.description, /research:j1 = Research: GPUs \(running\)/);
    assert.ok(isTaskStepsToolName(SHOW_TASK_TOOL_NAME));
  });

  it("show_task reports the task it pinned and refuses one that isn't there", async () => {
    const shown = [];
    const src = createTaskStepsToolSource({ listTasks: () => TASKS, onShowTask: (id) => shown.push(id) });
    const result = JSON.parse(await src.executeTool(SHOW_TASK_TOOL_NAME, { task_id: " self-work " }));
    assert.deepEqual(result, { ok: true, task: { id: "self-work", title: "#12: fix it", status: "waiting" } });
    assert.deepEqual(shown, ["self-work"]);
    await assert.rejects(src.executeTool(SHOW_TASK_TOOL_NAME, { task_id: "agent:run1" }), /No background task/);
    await assert.rejects(src.executeTool(SHOW_TASK_TOOL_NAME, { task_id: "nope" }), /No background task/);
    assert.deepEqual(shown, ["self-work"]);
  });

  it("a list that throws just means nothing to pin", () => {
    const src = createTaskStepsToolSource({ listTasks: () => { throw new Error("boom"); } });
    assert.equal(src.listToolSchemas().length, 1);
  });
});

