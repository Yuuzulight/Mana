// Accept one verdict, optionally wrapped in a closed thought or a JSON fence.
// Never recover an inner object from a broken envelope or a second verdict.
function parseVerdict(choice) {
  if (choice?.finish_reason != null && choice.finish_reason !== "stop") return null;
  let text = choice?.message?.content;
  if (typeof text !== "string" || text.length > 16384) return null;
  text = text.trim().replace(/^<think>[\s\S]*?<\/think>\s*/i, "");
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) text = fence[1];
  try {
    const verdict = JSON.parse(text);
    const { complete, missing } = verdict;
    if (Object.keys(verdict).length !== 2 || typeof complete !== "boolean" ||
        !Array.isArray(missing) || missing.length > 4 || complete !== (missing.length === 0) ||
        missing.some(item => typeof item !== "string" || !item.trim() || item.length > 160)) return null;
    // JSON.parse silently accepts duplicate keys, including escaped spellings.
    const keys = text.match(/"(?:[^"\\]|\\.)*"\s*:/g);
    if (keys?.length !== 2) return null;
    return { complete, missing: missing.map(item => item.trim()) };
  } catch {
    return null;
  }
}

function createGoalReview(context) {
// Issue #676: goal mode's nudge when the model answers without a tool.
  function goalRecheckMessage(goal, missing = []) {
    const stillMissing = missing.length ? `\nStill missing: ${missing.join("; ")}` : "";
    return {
      role: "user",
      content: `Goal: ${goal}${stillMissing}\nIf it's done, call ${context.SESSION_GOAL_FINISH_TOOL_NAME} with the reason; otherwise do the next step.`,
    };
  }

function goalEvidence(goal, calls, toolNames) {
    const lastIndex = (pred) => calls.reduce((found, c, i) => (pred(c) ? i : found), -1);
    const lastEdit = lastIndex((c) => c.name === context.CODING_EDIT_TOOL_NAME && c.status === "ok");
    const lastTest = lastIndex((c) => c.name === context.CODING_TEST_TOOL_NAME && typeof c.passed === "boolean");
    const gaps =
      lastEdit < 0 && toolNames.includes(context.CODING_EDIT_TOOL_NAME) && context.EDIT_GOAL_RE.test(goal)
        ? [`no edit was made yet (${context.CODING_EDIT_TOOL_NAME} never succeeded)`]
        : [];
    let tests = "";
    if (lastTest >= 0 && lastTest > lastEdit) {
      const output = (() => {
        try {
          return String(JSON.parse(calls[lastTest].result.split("\n[", 1)[0]).output || "");
        } catch (e) {
          return "";
        }
      })();
      tests = `Latest test run, after the last edit: ${calls[lastTest].passed ? "passed" : "FAILED"}\n${output.slice(-1500)}`;
    } else if (toolNames.includes(context.CODING_TEST_TOOL_NAME)) {
      tests = "Tests: not run since the last edit.";
    }
    return { gaps, tests };
  }

// Issue #676: one schema-constrained call (same shape as repairToolCalls)
  // asking whether the draft actually does what was asked. Returns
  // {complete, missing[]}, or null when the check itself fails -- a broken
  // review must never block or rewrite the answer. #787: an evidence gap
  // decides first; the model sees each call's actual result and the latest
  // test run, not just that the calls ran.
  async function reviewGoalCompletion({ prompt, goal, toolCalls, toolNames, draft, maxTokens, profile, contextSize = Infinity }) {
    const { gaps, tests } = goalEvidence(goal, toolCalls, toolNames);
    if (gaps.length) return { complete: false, missing: gaps, evidence: true };
    const calls = toolCalls
      .map(
        (c) =>
          `- ${c.name}(${JSON.stringify(c.args || {}).slice(0, 200)}) ${c.ok ? "ok" : `error: ${c.error}`}` +
          (c.result ? `\n  result: ${c.result.slice(0, 800)}` : ""),
      )
      .join("\n") || "(none)";
    try {
      await context.ensureServer(profile);
      // Match the local loop's token estimate. Leave room for schema and template
      // overhead, and keep the verdict separate from any tool-round thinking.
      const input = [prompt, goal, calls, tests, draft].join("");
      const room = contextSize - Math.ceil(input.length / 3) - 512;
      if (room < 512) return null;
      const resp = await context.fetchImpl(`http://127.0.0.1:${context.state.port}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [
            {
              role: "system",
              content: 'Judge only tool evidence against the request. Claims alone or failing relevant tests are insufficient. Output ONLY {"complete":true,"missing":[]} or {"complete":false,"missing":["short specific gap"]}. At most four gaps, each under 160 characters.',
            },
            {
              role: "user",
              content: `Request:\n${prompt}\n\nGoal:\n${goal}\n\nTool calls made:\n${calls}${tests ? `\n\n${tests}` : ""}\n\nDraft answer:\n${draft}`,
            },
          ],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "goal_review",
              schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  complete: { type: "boolean" },
                  missing: { type: "array", maxItems: 4, items: { type: "string", maxLength: 160 } },
                },
                required: ["complete", "missing"],
              },
            },
          },
          ...context.buildSamplingParams({
            profile, task: "tools", thinking: false, env: context.env,
            maxTokens: Math.min(room, Math.max(1024, maxTokens || 0)),
          }).params,
        }),
      });
      if (!resp.ok) return null;
      const json = await resp.json();
      return json?.json_valid === false ? null : parseVerdict(json?.choices?.[0]);
    } catch (e) {
      return null;
    }
  }

  return { goalRecheckMessage, goalEvidence, reviewGoalCompletion };
}

module.exports = { createGoalReview, parseVerdict };
