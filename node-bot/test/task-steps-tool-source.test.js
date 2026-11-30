const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  TASK_STEPS_TOOL_NAME,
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
});
