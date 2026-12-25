const { compactToolResult } = require("../tool-context-guard");
const CONNECTION_RESET = new Set(["ECONNRESET", "UND_ERR_SOCKET"]);

// Aether converts a single required {name, arguments} object into an
// OpenAI tool call. Match each name to its own policy schema. This only
// constrains generation; argument checks and approval still run below.
function constrainedToolFields(tools) {
  const schema = {
    oneOf: tools.map(({ function: fn }) => ({
      type: "object",
      properties: {
        name: { type: "string", const: fn.name },
        arguments: fn.parameters || { type: "object" },
      },
      required: ["name", "arguments"],
      additionalProperties: false,
    })),
  };
  return {
    tools,
    tool_choice: "required",
    response_format: { type: "json_schema", json_schema: { name: "self_work_call", schema } },
  };
}

function rejectsConstraint(reason) {
  let error;
  try { error = JSON.parse(reason)?.error; } catch { /* plain text */ }
  if (error?.param) {
    return /^(response_format|json_schema|tool_choice)(?:\.|$)/i.test(error.param) &&
      /unsupported|invalid|not supported/i.test(error.code || error.message || "");
  }
  // Only the diagnostic itself may identify the rejected field. A quoted
  // fragment of invalid message content can contain the same words.
  const message = String(error?.message || reason).trim();
  return /^(?:unsupported|invalid)\s+(?:(?:parameter|field|value for)[: ]+)?["'`]?(?:response_format|json_schema|tool_choice)["'`]?(?:[.:]|$)/i.test(message) ||
    /^["'`]?(?:response_format|json_schema|tool_choice)["'`]?\s+(?:is\s+)?(?:unsupported|invalid|not supported)\b/i.test(message);
}

// Keep the full result for approval and goal review. Only cap the model copy.
const MAX_RESULT_CHARS = 3200;
function boundedResult(text, contextSize) {
  const limit = Math.max(512, Math.min(MAX_RESULT_CHARS, Math.floor(contextSize / 6)));
  if (text.length <= limit) return text;
  const note = "\n[truncated; narrow the search or read a smaller line range]\n";
  return text.slice(0, limit - note.length - 256) + note + text.slice(-256);
}

// Only rewrite the model copy. Keep call IDs, arguments, the plan and current evidence.
function compactWorkResults(entries, pressure) {
  const replacements = [];
  const changed = new Set();
  const seen = new Set();
  let saved = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const { call, message } = entries[i];
    if (!call.ok) continue;
    const path = call.args?.path;
    let summary;
    if (call.name === "coding__propose_edit" && call.status === "ok") {
      if (seen.has(call.name)) summary = { modified: path };
      changed.add(path);
    } else if (call.name === "self_work__read") {
      const range = JSON.stringify([path, call.args?.start_line, call.args?.end_line]);
      if (changed.has(path) || seen.has(range)) summary = { staleRead: path };
      seen.add(range);
    } else if (call.name === "coding__run_tests" && typeof call.passed === "boolean") {
      if (seen.has(call.name)) summary = { superseded: true, passed: call.passed };
    } else if (call.name === "self_work__review") {
      if (seen.has(call.name)) summary = { reviewed: call.args?.pass };
    } else continue;
    seen.add(call.name);
    if (!summary) continue;
    const text = JSON.stringify(summary);
    if (text.length < message.content.length) {
      saved += message.content.length - text.length;
      replacements.push({ message, text });
    }
  }
  // Preserve the cached prefix until we can recover a full result or need room.
  if (!pressure && saved < MAX_RESULT_CHARS) return 0;
  for (const { message, text } of replacements) message.content = text;
  return saved;
}

// The judge has a separate prompt budget and no cached tool prefix to preserve.
// Start from full results so the latest test output survives model-side truncation.
function compactJudgeEvidence(calls) {
  const entries = calls.map(call => ({ call, message: { content: call.result || "" } }));
  compactWorkResults(entries, true);
  return entries.map(({ call, message }) =>
    message.content === (call.result || "") ? call : { ...call, result: message.content });
}

function createToolReply(context) {
async function runToolAwareReply(
    prompt,
    toolPolicy,
    {
      maxTokens = 512,
      profile = "default",
      overrideSystemPrompt = null,
      maxRounds,
      maxToolCallsPerRound,
      maxMs,
      extraMessages = null,
      // #675: true on a "think harder" turn -- every round thinks. May be a
      // function, read each round: Mana's deep_thinking__set can switch it
      // mid-reply.
      thinking,
      goal = null,
      // #1124: (round, roundLimit) at the start of each round.
      onRound = null,
      // #1318: (text) when a round shows reply text alongside its tool calls.
      onRoundText = null,
      // #1467: the running model's own card settings instead of the profile's (self-work).
      modelCard = false,
      selfWork = false,
    } = {},
  ) {
    if (typeof context.fetchImpl !== "function") {
      throw new Error("fetch is not available; cannot use llama-server");
    }
    if (!toolPolicy || typeof toolPolicy.executeTool !== "function") {
      throw new Error(
        "runToolAwareReply requires a toolPolicy with executeTool()",
      );
    }
    const startedAt = context.nowMs();
    const initialLoad = async () => {
      await context.ensureServer(profile, extraMessages?.images, { signal: extraMessages?.signal });
      if (context.state.hasLoraAdapters) await context.applyLoraAdapter('assistant');
    };
    await (context.withModelOperation ? context.withModelOperation(initialLoad) : initialLoad());
    extraMessages?.signal?.throwIfAborted();

    const goalText = String(goal || "").trim();
    const goalMode = Boolean(goalText);
    const roundLimit = Math.max(
      1,
      Number(
        maxRounds ??
          (goalMode ? context.env.MANA_GOAL_MODE_MAX_ROUNDS ?? 30 : context.env.MANA_TOOL_CALLING_MAX_ROUNDS ?? 4),
      ),
    );
    const callsPerRoundLimit = Math.max(
      1,
      Number(maxToolCallsPerRound ?? context.env.MANA_TOOL_CALLING_MAX_CALLS_PER_ROUND ?? 5),
    );
    const timeLimitMs = Math.max(
      1,
      Number(
        maxMs ??
          (goalMode ? context.env.MANA_GOAL_MODE_MAX_MS ?? 600000 : context.env.MANA_TOOL_CALLING_MAX_MS ?? 60000),
      ),
    );
    // Issue #676: a 30-round loop can outgrow the context; stopping first
    // keeps the work instead of a llama-server error discarding it.
    const localWork = selfWork && !context.chatUrl;
    const mode = context.env.MANA_SELF_WORK_CONSTRAINED ?? "auto";
    let advertised = false;
    const contextSize = goalMode ? await context.getContextSize((caps) => {
      advertised = caps?.json_schema === true && caps?.tool_choice === true;
    }) : Infinity;
    const promptTokenLimit = Math.floor(contextSize * 0.8);
    let useConstraints = localWork && (mode === "1" || (mode === "auto" && advertised));
    const deadline = startedAt + timeLimitMs;
    const MAX_CONSECUTIVE_TOOL_ERRORS = 3;

    // Build once before the first POST. Never rewrite the cached prefix on a retry.
    const planning = localWork && typeof toolPolicy.prepareLocalPlan === "function";
    if (planning) prompt += toolPolicy.prepareLocalPlan();
    const messages = context.buildMessages(
      overrideSystemPrompt || context.systemPromptOf(),
      prompt,
      extraMessages,
    );

    const workResults = [];
    let countedMessages = 0;
    async function complete(toolsEnabled) {
      const generate = async () => {
      // Issue #417: a tool executed mid-loop (vision__look) can swap the
      // local server to a different model out from under this loop --
      // ensureServer() at the top of runToolAwareReply only confirms the
      // model once, before round 1. Re-ensuring here, on every round, is
      // the root-cause fix: whatever the last tool call left loaded, the
      // configured profile's model is back in place before the next
      // request goes out. On the common no-swap path this is just a cheap
      // isHealthy() check (ensureServerConfig's early-return), not a real
      // restart.
      await context.ensureServer(profile, null, { signal: extraMessages?.signal });
      if (context.state.hasLoraAdapters) await context.applyLoraAdapter('assistant');
      extraMessages?.signal?.throwIfAborted();
      // #675: never DRY/XTC here, and no thinking unless this is a "think
      // harder" turn -- both can break tool-call JSON. When it thinks,
      // llama-server returns the reasoning apart from content and
      // tool_calls (reasoning_content); the loop below never sends it back
      // or parses it, and strips any <think> block left inside content.
      // The scoped local agent exposes a phase-dependent getter. Never
      // reuse its previous permissions or send hidden goalTools.
      const tools = toolsEnabled ? toolPolicy.tools : null;
      const constrained = useConstraints && tools?.length;
      let toolFields = toolsEnabled
        ? constrained ? constrainedToolFields(tools) : { tools, tool_choice: "auto" }
        : { tool_choice: "none" };
      if (localWork && goalMode) {
        // The server counted only the previous prompt. Include everything
        // appended since, and estimate the full payload if usage is absent
        // or the scoped tool list grew. Same heuristic as fitThinkingToContext.
        const estimate = value => Math.ceil(JSON.stringify(value).length / 3);
        const pressure = Math.max(promptTokens, estimate({ messages, ...toolFields })) > promptTokenLimit * 0.75;
        const saved = compactWorkResults(workResults, pressure);
        const next = Math.max(estimate({ messages, ...toolFields }),
          promptTokens - Math.floor(saved / 4) + estimate(messages.slice(countedMessages)));
        if (next > promptTokenLimit) throw new Error("Self-work prompt exceeds the available context");
      }
      const think = typeof thinking === "function" ? thinking() : thinking;
      const { params } = context.buildSamplingParams({ profile, task: "tools", maxTokens, thinking: think, env: context.env, model: modelCard ? context.state?.model : null });
      if (think === true || think > 0) await context.fitThinkingToContext(params, { messages, ...toolFields });
      // #1406: a remote OpenAI-compatible endpoint (DeepSeek) runs this
      // same loop through chatUrl and requestHeaders; local is llama-server.
      const url = context.chatUrl ? context.chatUrl() : `http://127.0.0.1:${context.state.port}/v1/chat/completions`;
      const headers = { "Content-Type": "application/json", ...(context.requestHeaders ? context.requestHeaders() : {}) };
      const privacy = require("../../utils/cloud-privacy-proxy").createCloudPrivacyProxy(url, { sessionId: extraMessages?.sessionId, apiKey: headers.Authorization?.replace(/^Bearer /i, "") });
      const send = () => context.fetchImpl(
        url,
        {
          method: "POST",
          redirect: "error",
          signal: extraMessages?.signal,
          headers,
          body: JSON.stringify(privacy.protect({ messages, ...toolFields, ...params })),
        },
      );
      // #1420: a connection to her own llama-server that reset produced
      // nothing, so it's tried once more. A timeout already ran the whole
      // generation and isn't repeated; a remote model never is.
      // A remote loop that asks for retries (the bench, running unattended) waits out a network error or an overloaded
      // or rate-limited API, 5 s doubling to 5 minutes, instead of ending the run on one failed request.
      const sendWithRetries = async () => {
        for (let attempt = 0; ; attempt += 1) {
          let failed = null;
          try {
            const r = await send();
            if (r.ok || ![408, 409, 429, 500, 502, 503, 504].includes(r.status)) return r;
            failed = new Error(`remote model reply failed (${r.status})`);
            if (attempt >= context.remoteRetries) return r;
          } catch (e) {
            if (extraMessages?.signal?.aborted || attempt >= context.remoteRetries) throw e;
            failed = e;
          }
          console.warn(`remote model: ${failed.message}; trying again in ${Math.min(300, 5 * 2 ** attempt)} s`);
          await context.sleep(Math.min(300000, 5000 * 2 ** attempt));
          extraMessages?.signal?.throwIfAborted();
        }
      };
      let resp;
      try {
        resp = context.chatUrl && context.remoteRetries > 0 ? await sendWithRetries() : await send();
      } catch (e) {
        if (context.chatUrl || !CONNECTION_RESET.has(e?.cause?.code)) throw e;
        await context.sleep(2000);
        extraMessages?.signal?.throwIfAborted();
        resp = await send();
      }
      // A proxy can advertise more than its loaded backend supports.
      // Retry only an explicit format rejection, once per conversation.
      if (constrained && [400, 422, 501].includes(resp.status)) {
        const reason = await resp.text().catch(() => "");
        if (!rejectsConstraint(reason)) {
          throw new Error(`llama-server reply failed (${resp.status}): ${reason.slice(0, 500)}`);
        }
        useConstraints = false;
        toolFields = { tools, tool_choice: "auto" };
        extraMessages?.signal?.throwIfAborted();
        resp = await send();
      }
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        throw new Error(
          `${context.chatUrl ? "remote model" : "llama-server"} reply failed (${resp.status}): ${text.slice(0, 500)}`,
        );
      }
      const json = privacy.response(await resp.json());
      // #1406: a remote reply's usage, for API spending.
      context.onResponse?.(json);
      if (context.stripThinking(json?.choices?.[0]?.message?.content)?.trim()) extraMessages?.onReplyStarted?.();
      context.logPromptCache("llama-server-tool-reply", json && json.timings);
      return json;
      };
      return context.withModelOperation ? context.withModelOperation(generate, Math.max(1, Number(context.threads) || 1)) : generate();
    }

    // #1214 & Wave 1B #38: compact older verbose tool results into bounded
    // structured working-state cards while preserving the #1214 trimmed header.
    const trimmed = new context.WeakSet();
    function trimOldToolResults() {
      const results = messages.filter((m) => m.role === "tool");
      for (const m of results.slice(0, -context.KEEP_RECENT_TOOL_RESULTS)) {
        if (trimmed.has(m) || String(m.content).length <= 400) continue;
        const compacted = compactToolResult(m.name || "tool", m.content, { maxChars: 600 });
        const stateTag = compacted.compacted && compacted.summary
          ? ` | state=${JSON.stringify(compacted.summary).slice(0, 360)}`
          : "";
        m.content = `${String(m.content).slice(0, 200)}\n...[older result trimmed to save room; call the tool again if you need it${stateTag}]`;
        trimmed.add(m);
      }
    }

    // #1406: DeepSeek's thinking mode wants every earlier turn's reasoning
    // sent back while tools are on (a 400 otherwise); llama-server doesn't.
    const said = (fields) => ({
      role: "assistant",
      ...fields,
      ...(context.keepReasoning && message.reasoning_content ? { reasoning_content: message.reasoning_content } : {}),
    });

    const executedToolCalls = [];
    // #787: what each call returned, for the goal review only -- kept out of
    // executedToolCalls, which the caller persists with the turn.
    const reviewLog = [...(toolPolicy.recoveredEvidence || [])];
    let message = {};
    let rounds = 0;
    let consecutiveToolErrors = 0;
    // Issue #401: set when the model calls session_goal__finish, believing
    // the session's user-stated goal is done. Folded into the existing
    // budgetExhausted check below so a genuine finish reuses the same
    // "force a real final answer now" path the round/time/error caps
    // already use, instead of a second code path.
    let goalFinished = false;
    // Issue #676: goal-mode state, see the header comment.
    let unansweredRechecks = 0;
    let reviewCycles = 0;
    let stalled = false;
    let awaitingApproval = false;
    let promptTokens = 0;
    let notDone = "";
    const outOfBudget = () =>
      rounds >= roundLimit || context.nowMs() > deadline || promptTokens > promptTokenLimit;

    // #898: once per reply, a claim of a memory write that didn't happen
    // goes back to her with memoryClaimNote. Goal mode's own review
    // already checks claims against the tool calls.
    let memoryRechecked = false;
    function recheckMemoryClaim() {
      if (goalMode || memoryRechecked) return false;
      if (!toolPolicy.tools.some((t) => t.function?.name === context.MEMORY_REMEMBER_TOOL)) return false;
      const reply = context.stripThinking(message.content);
      const note = context.memoryClaimNote(reply, reviewLog);
      if (!note) return false;
      memoryRechecked = true;
      messages.push(said({ content: reply }), { role: "user", content: note });
      return true;
    }

    // Issue #676: the end of a goal-mode run. True means the review found
    // something missing and there's budget for another cycle.
    async function reviewAndResume() {
      if (!goalMode) return false;
      const review = await context.reviewGoalCompletion({
        prompt,
        goal: goalText,
        contextSize,
        toolCalls: localWork ? compactJudgeEvidence(reviewLog) : reviewLog,
        toolNames: (toolPolicy.goalTools || toolPolicy.tools).map((t) => t.function.name),
        draft: context.stripThinking(message.content),
        maxTokens,
        profile,
      });
      toolPolicy.onGoalReview?.(review);
      notDone = "";
      if (!review && localWork) notDone = "the completion review was inconclusive";
      if (!review || review.complete) return false;
      if (
        // #787: a stall still gets its cycles when the gap is one the run
        // shows outright (no edit made) -- the generic re-checks never said so.
        (stalled && !review.evidence) ||
        awaitingApproval ||
        reviewCycles >= 2 ||
        consecutiveToolErrors >= MAX_CONSECUTIVE_TOOL_ERRORS ||
        outOfBudget()
      ) {
        notDone = review.missing.join("; ") || "the goal isn't finished";
        return false;
      }
      reviewCycles += 1;
      goalFinished = false;
      stalled = false;
      unansweredRechecks = 0;
      messages.push(
        said({ content: message.content || "" }),
        context.goalRecheckMessage(goalText, review.missing),
      );
      return true;
    }

    for (let round = 1; round <= roundLimit; round += 1) {
      rounds = round;
      // #491: onRound may wait (a mid-task handoff) and return a note for her.
      const handoff = await onRound?.(round, roundLimit);
      if (typeof handoff === "string" && handoff) messages.push({ role: "user", content: handoff });
      // #1214: past 60% of the context, older tool results shrink to a
      // stub she can fetch again, before the 80% guard ends the run.
      // Local self-work compacts superseded evidence before estimating the next POST.
      if (!localWork && goalMode && promptTokens > promptTokenLimit * 0.75) trimOldToolResults();
      let json;
      try {
        json = await complete(true);
      } catch (e) {
        // #1209: a call llama-server couldn't parse (arguments cut off at the
        // token limit, or badly escaped) goes back as a tool error to make
        // again, shorter -- up to the consecutive-error cap.
        const unparsed = /Failed to parse tool call arguments/i.test(e.message);
        if (unparsed && ++consecutiveToolErrors < MAX_CONSECUTIVE_TOOL_ERRORS) {
          messages.push({ role: "user", content: context.TOOL_CALL_UNPARSED_NOTE });
          continue;
        }
        // #787: one round's tool results (file contents, test output) can
        // jump past the 80% guard below and the whole context. Keep the run's
        // work and say why it stopped, rather than failing the reply.
        if (!goalMode || !(unparsed || /exceeds the available context/i.test(e.message))) throw e;
        notDone = unparsed ? "the tool calls kept failing to parse" : "the conversation outgrew the model's context";
        break;
      }
      countedMessages = messages.length;
      // Aether reports the full prompt in usage and includes cache_n in prompt_n.
      // llama-server's timing-only response reports the uncached portion separately.
      promptTokens = Number(json?.usage?.prompt_tokens) ||
        (Number(json?.timings?.cache_n) || 0) + (Number(json?.timings?.prompt_n) || 0);
      message = (json && json.choices && json.choices[0] && json.choices[0].message) || {};
      const visibleContent = context.stripThinking(message.content);
      let requestedToolCalls = Array.isArray(message.tool_calls)
        ? message.tool_calls
        : [];

      if (!requestedToolCalls.length) {
        requestedToolCalls = context.parseTextToolCalls(visibleContent, toolPolicy.tools);
      }
      if (!requestedToolCalls.length && context.looksLikeFailedToolCallJson(visibleContent)) {
        // #621: deterministic recovery tried before the re-ask -- fixes code fences,
        // doubled braces, trailing commas, and unescaped Windows path backslashes in-process
        const repaired = context.repairToolCallText(visibleContent, toolPolicy.tools);
        if (repaired.length) {
          requestedToolCalls = repaired.map((call, index) => ({
            id: `repair_text_${Date.now()}_${index}`,
            type: "function",
            function: {
              name: call.name,
              arguments: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments || {}),
            },
          }));
        }
      }
      if (!requestedToolCalls.length && context.looksLikeFailedToolCallJson(visibleContent)) {
        // Issue: this method's own header comment documents that some
        // model/template combos (qwen2.5-coder-7b confirmed) never
        // populate `tool_calls` at all -- they leak the call they meant to
        // make into `content` instead, sometimes malformed (verified
        // directly: a raw request against that exact model returned
        // `content: '{{"name": "get_weather", ...'` -- a literal double
        // brace, not valid JSON). Confirmed the fix empirically before
        // writing this: re-asking with response_format's json_schema
        // constraint reliably produces clean, schema-conforming JSON even
        // from this same broken model/template pair. Only fires when the
        // native path already failed -- the common/working case (e.g. the
        // default profile) never pays for the extra request.
        requestedToolCalls = await context.repairToolCalls(messages, toolPolicy.tools, maxTokens, profile);
      }

      if (!requestedToolCalls.length) {
        // Issue #676: in goal mode a plain reply isn't the end -- re-ask
        // against the goal, until two re-checks in a row go unanswered.
        if (goalMode && !outOfBudget()) {
          if (unansweredRechecks < 2) {
            unansweredRechecks += 1;
            messages.push(said({ content: visibleContent }), context.goalRecheckMessage(goalText));
            continue;
          }
          stalled = true;
        }
        if (recheckMemoryClaim()) {
          // She can still call memory__remember; with no rounds left she
          // only gets to correct the reply.
          if (!outOfBudget()) continue;
          message = (await complete(false))?.choices?.[0]?.message || {};
        }
        if (await reviewAndResume()) continue;
        break; // model produced a real answer -- no more tools requested
      }
      unansweredRechecks = 0;

      const boundedCalls = requestedToolCalls.slice(0, callsPerRoundLimit);
      // #1337: awaited, so its sentences go out before this round's tool events.
      if (visibleContent) await onRoundText?.(visibleContent);
      messages.push(said({
        content: visibleContent || null,
        tool_calls: boundedCalls,
      }));

      // Pending stops this batch in every mode. Ordinary chat still needs
      // its next turn to check claims about a queued memory write (#898).
      let batchPending = false;
      for (const call of boundedCalls) {
        if (batchPending) {
          // Keep the assistant/tool ID pairs valid without dispatching
          // anything else from the batch or counting it as execution.
          messages.push({ role: "tool", tool_call_id: call.id, content: "Skipped: awaiting approval." });
          continue;
        }
        const name = call.function && call.function.name;
        // #621: arguments that didn't parse, or a required one that didn't
        // arrive, go back as a tool error below; the tool doesn't run.
        const parameters = (toolPolicy.tools || []).find((t) => t?.function?.name === name)?.function?.parameters;
        const checked = context.checkToolCallArgs(call.function && call.function.arguments, parameters);
        const args = checked.args || {};

        let resultText;
        try {
          // Issue #169: await, not a bare call -- an MCP-sourced tool's
          // executeTool() is inherently async (network/child-process I/O),
          // unlike the local read_file tool this loop originally only ever
          // saw. Awaiting a plain (non-Promise) return value is a no-op, so
          // this stays exactly backward-compatible with tool-policy.js's
          // synchronous executeTool().
          // #1258: a call without a required argument (lost in parsing, or
          // cut off at the token limit) goes back saying which, and why.
          const cut = json?.choices?.[0]?.finish_reason === "length" ? ": your reply hit its token limit and the call was cut off" : "";
          if (checked.problem) {
            throw new Error(
              `${name}'s arguments ${checked.problem}${cut}. Make the call again with complete JSON arguments (for a code change, replace only the lines that change).`,
            );
          }
          if (checked.missing.length) {
            throw new Error(
              `${name} needs ${checked.missing.join(", ")}, which didn't arrive${cut}. Make the call again with every required argument (for a code change, give old_text and replace only the lines that change).`,
            );
          }
          // Inspect the parsed object, including keys and JSON unicode escapes.
          if (context.chatUrl && /\[(?:redacted|T_[0-9a-fA-F]{8}|(?:PATH|PERSON|EMAIL|REPO|TERM)_\d+)\]/.test(JSON.stringify(args))) {
            throw new Error("Cloud tool arguments contain unresolved private values");
          }
          const result = await toolPolicy.executeTool(name, args);
          resultText = String(result);
          executedToolCalls.push({ name, args, ok: true });
          let parsed = {};
          try {
            // Self-work may append a bracketed round reminder to its single-line JSON.
            parsed = JSON.parse(localWork ? resultText.split("\n[", 1)[0] : resultText) || {};
          } catch (e) {}
          reviewLog.push({ name, args, ok: true, status: parsed.status, passed: parsed.passed, result: resultText });
          consecutiveToolErrors = 0;
          if (name === context.SESSION_GOAL_FINISH_TOOL_NAME) {
            goalFinished = true;
          }
          // Issue #676: a call waiting on a human (#669 approval queue) ends
          // goal mode -- retrying would only queue up more approvals.
          batchPending = parsed.status === "pending" || (goalMode && parsed.status === "blocked");
          awaitingApproval ||= goalMode && batchPending;
        } catch (e) {
          resultText = `Error: ${e.message}`;
          executedToolCalls.push({ name, args, ok: false, error: e.message });
          reviewLog.push({ name, args, ok: false, error: e.message });
          consecutiveToolErrors += 1;
        }

        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: planning ? boundedResult(resultText, contextSize) : resultText,
        });
        if (localWork) workResults.push({ call: reviewLog.at(-1), message: messages.at(-1) });
      }

      const budgetExhausted =
        goalFinished ||
        awaitingApproval ||
        outOfBudget() ||
        consecutiveToolErrors >= MAX_CONSECUTIVE_TOOL_ERRORS;
      if (budgetExhausted) {
        // Force a real answer from whatever's been learned so far instead
        // of looping again (or returning nothing) -- tool_choice: "none"
        // means the model cannot request yet another tool call here.
        let finalJson;
        try {
          finalJson = await complete(false);
        } catch (e) {
          // #1214: the forced answer can pass the context too; keep the work.
          if (!goalMode || !/exceeds the available context/i.test(e.message)) throw e;
          notDone = "the conversation outgrew the model's context";
          message = {};
          break;
        }
        message = (finalJson && finalJson.choices && finalJson.choices[0] && finalJson.choices[0].message) || {};
        if (recheckMemoryClaim()) message = (await complete(false))?.choices?.[0]?.message || {};
        if (await reviewAndResume()) continue;
        break;
      }
    }

    const draft = context.stripThinking(message.content);
    const content = notDone ? `Not done yet: ${notDone}${draft ? `\n\n${draft}` : ""}` : draft;

    context.scheduleIdleShutdown();
    context.logPerf("llama-server-tool-reply", startedAt);
    // #1287: and the messages as the model saw them (her self-work traces).
    return { content, toolCalls: executedToolCalls, rounds, messages };
  }

  return { runToolAwareReply };
}

module.exports = { createToolReply };
