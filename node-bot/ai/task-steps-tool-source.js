// Transient inline checklist tool for chat replies.
// Lets Mana publish a live multi-step task checklist inside the chat window
// while working, without triggering approval prompts or cluttering tool-step logs.

const TASK_STEPS_TOOL_PREFIX = "task_steps";
const TASK_STEPS_TOOL_NAME = `${TASK_STEPS_TOOL_PREFIX}__update`;
// #1541: pins a live card for one background task into the chat.
const SHOW_TASK_TOOL_NAME = `${TASK_STEPS_TOOL_PREFIX}__show_task`;
const MAX_LISTED_TASKS = 12;
const MAX_STEPS = 12;
const MAX_TITLE_CHARS = 120;
const VALID_STATUSES = new Set(["pending", "in_progress", "done", "skipped", "failed"]);

const UPDATE_TOOL_SCHEMA = {
  type: "function",
  function: {
    name: TASK_STEPS_TOOL_NAME,
    description:
      "Publish or update a live progress checklist shown inside the chat window for multi-step tasks. " +
      "Always send the full ordered list of 1-12 steps on each update, marking active work as in_progress " +
      "and completed steps as done. Skip this tool for simple single-turn questions.",
    parameters: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          description: "Full ordered checklist (1-12 steps) replacing any previous list for this turn.",
          items: {
            type: "object",
            properties: {
              title: {
                type: "string",
                description: "Short imperative step title (2-8 words).",
              },
              status: {
                type: "string",
                enum: ["pending", "in_progress", "done", "skipped", "failed"],
                description: "Current state of this step.",
              },
            },
            required: ["title", "status"],
            additionalProperties: false,
          },
        },
      },
      required: ["steps"],
      additionalProperties: false,
    },
  },
};

function cleanTitle(value) {
  return String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, MAX_TITLE_CHARS);
}

function normalizeTaskSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) return [];
  const normalized = [];
  for (const item of rawSteps) {
    if (!item || typeof item !== "object") continue;
    const title = cleanTitle(item.title ?? item.label);
    if (!title) continue;
    const rawStatus = typeof item.status === "string" ? item.status.trim().toLowerCase() : "pending";
    const status = VALID_STATUSES.has(rawStatus) ? rawStatus : "pending";
    normalized.push({ title, status });
    if (normalized.length >= MAX_STEPS) break;
  }
  return normalized;
}

function isTaskStepsToolName(name) {
  return typeof name === "string" && name.startsWith(`${TASK_STEPS_TOOL_PREFIX}__`);
}

// Tasks worth pinning: what's running, waiting or just ended, not her own
// reply run (its checklist is task_steps__update) or idle scheduled jobs.
function pinnableTasks(listTasks) {
  let tasks = [];
  try {
    tasks = typeof listTasks === "function" ? listTasks() || [] : [];
  } catch (e) {
    return [];
  }
  return tasks.filter((t) => t?.id && t.kind !== "agent" && t.status !== "scheduled").slice(0, MAX_LISTED_TASKS);
}

function showTaskSchema(tasks) {
  const listed = tasks.map((t) => `${t.id} = ${cleanTitle(t.title)} (${t.status})`).join("; ");
  return {
    type: "function",
    function: {
      name: SHOW_TASK_TOOL_NAME,
      description:
        "Pin a live progress card for one of your background tasks into the chat. The card keeps updating " +
        "by itself (steps, progress, time left, latest step) until the task ends. Use it when I ask how a " +
        `long task is going, or right after you start one. Current tasks: ${listed}.`,
      parameters: {
        type: "object",
        properties: {
          task_id: { type: "string", enum: tasks.map((t) => t.id), description: "The task to show." },
        },
        required: ["task_id"],
        additionalProperties: false,
      },
    },
  };
}

function createTaskStepsToolSource({ onUpdate, listTasks, onShowTask } = {}) {
  function listToolSchemas() {
    const tasks = pinnableTasks(listTasks);
    // No task to pin: no tool, so she can't promise a card that won't come.
    return tasks.length ? [UPDATE_TOOL_SCHEMA, showTaskSchema(tasks)] : [UPDATE_TOOL_SCHEMA];
  }

  async function executeTool(name, args) {
    if (name === SHOW_TASK_TOOL_NAME) {
      const id = String(args?.task_id ?? "").trim();
      const task = pinnableTasks(listTasks).find((t) => t.id === id);
      if (!task) throw new Error(`No background task with id ${JSON.stringify(id)} right now`);
      if (typeof onShowTask === "function") onShowTask(task.id);
      return JSON.stringify({ ok: true, task: { id: task.id, title: task.title, status: task.status } });
    }
    if (name !== TASK_STEPS_TOOL_NAME) {
      throw new Error(`Unknown task steps tool: ${name}`);
    }
    const steps = normalizeTaskSteps(args?.steps);
    if (steps.length === 0) {
      throw new Error("steps must be a non-empty array of { title, status } items");
    }
    if (typeof onUpdate === "function") {
      onUpdate(steps.map((s) => ({ ...s })));
    }
    return JSON.stringify({ ok: true, count: steps.length, steps });
  }

  return {
    listToolSchemas,
    executeTool,
    isKnownToolName: isTaskStepsToolName,
  };
}

module.exports = {
  TASK_STEPS_TOOL_PREFIX,
  TASK_STEPS_TOOL_NAME,
  SHOW_TASK_TOOL_NAME,
  MAX_STEPS,
  MAX_TITLE_CHARS,
  VALID_STATUSES,
  normalizeTaskSteps,
  isTaskStepsToolName,
  createTaskStepsToolSource,
};
