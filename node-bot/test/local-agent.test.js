const { test: nodeTest } = require("node:test");
const test = process.platform === "win32" ? nodeTest : nodeTest.skip;
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { createSelfWork, testEnv } = require("../self-work");
const { createToolReply } = require("../ai/llama/tool-reply");
const { createGoalReview } = require("../ai/llama/goal-review");
const { validatePlan } = require("../local-agent");
const native = require("../tools/native-execution");
const issue = { number: 42, title: "Fix add", body: "node-bot/util.js subtracts instead of adding. Run node --test test/util.test.js." };
const target = "node-bot/util.js", spec = "node-bot/test/util.test.js";
const read = ["self_work__read", { path: target }];
const plan = ["self_work__plan", { steps: ["Fix addition", "Run tests"], files: [target + ": scoped source"] }];
const edit = ["coding__propose_edit", { path: target, old_text: "a - b", new_text: "a + b", summary: "Fix addition" }];
const verify = ["coding__run_tests", { path: spec }];
const reviews = ["correctness", "edge cases", "scope"].map(pass => ["self_work__review", { pass }]);
const finish = ["session_goal__finish", { reason: "fixed and tested" }];
const sequence = [read, plan, edit, verify, ...reviews, finish];
const fixtureTest = "require('node:assert').equal(require('../util')(2,3),5);\n";
const source = "module.exports = (a,b) => a - b;\n";

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-agent-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe", windowsHide: true });
  git("init", "-q");
  fs.mkdirSync(path.join(dir, "node-bot/test"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".gitattributes"), "* text eol=lf\n");
  fs.writeFileSync(path.join(dir, target), source);
  fs.writeFileSync(path.join(dir, spec), fixtureTest);
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "fixture");
  let next = 0;
  const request = () => {
    const worktree = path.join(dir, "wt" + next++);
    git("worktree", "add", "--detach", worktree);
    return { issue, worktree, target, test: spec };
  };
  const approvals = [];
  const gate = {
    executors: new Map(),
    registerExecutor(action, run) { this.executors.set(action, run); },
    async requestApproval(action, data) {
      assert.equal(data.forceReview, true);
      assert.equal(data.payload.unrestricted, false);
      approvals.push(data.payload.nonce);
      if (this.deny) return { status: "denied" };
      return { status: "approved", result: await this.executors.get(action)(data.payload) };
    },
  };
  // Test double at the OS boundary only. Execute only these literal fixture bytes.
  t.mock.method(native, "runSandboxedTestCommand", async (command, cwd, opts) => {
    assert.equal(command, "node --test test/util.test.js");
    assert.equal(opts.unrestricted, false);
    assert.equal(fs.readFileSync(path.join(cwd, "test/util.test.js"), "utf8"), fixtureTest);
    const actual = fs.readFileSync(path.join(cwd, "util.js"), "utf8");
    assert.ok([source, source.replace("-", "+"), source.replace("-", "*")].includes(actual));
    try {
      execFileSync(process.execPath, ["--test", "test/util.test.js"], { cwd, env: testEnv(process.env), windowsHide: true });
      return { exitCode: 0, output: "1 passed" };
    } catch { return { exitCode: 1, output: "1 failed" }; }
  });
  const worker = (runToolAwareReply, extra = {}) => createSelfWork({
    env: { ...process.env, MANA_LOCAL_ONLY: "1", FIXTURE_SECRET: "private-fixture-value" },
    localAgentOnly: true, approvalGate: gate, ramPercent: () => 1, localRuntime: { runToolAwareReply },
    reviewEdit: async proposal => {
      assert.ok(proposal.intent.endsWith(issue.body));
      return { verdict: "holds" };
    }, ...extra,
  });
  return { request, worker, gate, approvals };
}

// Real Mana tool loop and goal evidence, scripted local HTTP responses.
function scripted(calls, sizes = [], accept = true) {
  const context = {
    env: {}, state: {}, fitThinkingToContext() {}, WeakSet, nowMs: Date.now, ensureServer() {}, getContextSize: () => 64000,
    buildMessages: (system, prompt) => [{ role: "system", content: system }, { role: "user", content: prompt }],
    buildSamplingParams: () => ({ params: {} }), stripThinking: s => s || "", logPromptCache() {},
    scheduleIdleShutdown() {}, logPerf() {}, SESSION_GOAL_FINISH_TOOL_NAME: finish[0],
    CODING_EDIT_TOOL_NAME: edit[0], CODING_TEST_TOOL_NAME: verify[0], EDIT_GOAL_RE: /Implement/,
    checkToolCallArgs: require("../ai/llama-server-runtime").checkToolCallArgs,
    async fetchImpl(_, { body }) {
      sizes.push(Buffer.byteLength(body));
      const req = JSON.parse(body);
      let message;
      if (req.response_format) message = { content: JSON.stringify({ complete: accept, missing: [] }) };
      else if (req.tool_choice === "none") message = { content: "Fixed and tested." };
      else {
        const call = calls.shift();
        assert.ok(call, req.messages.at(-1).content);
        const [name, args] = call;
        message = { tool_calls: [{ id: "i" + sizes.length, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
      }
      return { ok: true, json: async () => ({ choices: [{ message }] }) };
    },
  };
  Object.assign(context, createGoalReview(context));
  return createToolReply(context).runToolAwareReply;
}

test("stock and profiled serialized inputs including failed replacement, review and finish", async t => {
  const { request, worker } = fixture(t);
  for (const retry of [false, true]) {
    const calls = retry ? [read, plan, [edit[0], { ...edit[1], old_text: "absent" }], ...sequence] : sequence;
    for (const stock of [true, false]) {
      const sizes = [], script = [...calls], runLoop = scripted(script, sizes);
      const sw = worker(runLoop, { runLoop, localAgentOnly: !stock });
      const req = request();
      if (stock) {
        const result = await sw.bench(issue, req.worktree);
        assert.ifError(result.error);
        assert.equal(result.run.finished, true, JSON.stringify(result.reply?.messages?.slice(-2)));
      } else {
        const result = await sw.localAgent(req).result;
        assert.equal(result.status, "done", JSON.stringify(result));
      }
      assert.equal(script.length, 0);
      assert.equal(sizes.length, calls.length + 2);
      // The shared issue prefix includes the repo map and issue path hints
      // on every request, including the final independent review.
      assert.equal(sizes[0], stock ? 7679 : 3084);
      assert.equal(sizes.reduce((a,b) => a+b), stock ? (retry ? 124375 : 90436) : (retry ? 86172 : 63895));
    }
  }
});

async function drive(policy, calls) {
  for (const call of calls) await policy.executeTool(...call);
}

test("dependency and capability checks reject spoofed actions and expire stop", async t => {
  const { worker, request, approvals } = fixture(t);
  assert.throws(() => validatePlan(Array(5).fill({ id: "read", after: ["read"] })), /dependency/);
  const req = request();
  assert.throws(() => worker(() => {}).localAgent({ ...req, observe: "desktop" }), /unavailable/);
  assert.throws(() => worker(() => {}, { env: {} }).localAgent(req), /local-only/);
  const handle = worker(async (_, policy) => {
    assert.deepEqual(policy.tools.map(t => t.function.name), [read[0]]);
    await assert.rejects(policy.executeTool(...finish), /unavailable/);
    await assert.rejects(policy.executeTool(...edit), /unavailable/);
    await assert.rejects(policy.executeTool(read[0], { path: ".env" }), /Wrong target/);
    await drive(policy, [read, plan]);
    await assert.rejects(policy.executeTool(edit[0], { ...edit[1], new_text: "private-fixture-value" }), /Sensitive/);
    const editing = policy.executeTool(...edit);
    await assert.rejects(policy.executeTool(...edit), /unavailable/);
    await editing;
    await assert.rejects(policy.executeTool(...edit), /unavailable/);
    await assert.rejects(policy.executeTool(verify[0], { path: spec, execution: "unrestricted" }), /sandbox/);
    await assert.rejects(policy.executeTool(verify[0], { path: spec + " && echo" }), /sandbox/);
    handle.stop();
    await assert.rejects(policy.executeTool(...verify), /unavailable/);
  }).localAgent(req);
  assert.equal((await handle.result).status, "stopped");
  assert.throws(() => worker(() => {}).localAgent({ ...req, resume: true }), /Closed/);
  assert.equal(approvals.length, 0);
});

test("restart reconciles predicted edit and reruns verification without restoring approval", async t => {
  const { worker, request, approvals } = fixture(t);
  const req = request();
  const handle = worker(async (_, policy) => {
    await drive(policy, sequence.slice(0, 4));
    handle.pause();
  }).localAgent(req);
  assert.equal((await handle.result).status, "paused");
  const state = JSON.parse(fs.readFileSync(handle.checkpoint));
  assert.equal(state.history.length, 4);
  assert.ok(!JSON.stringify(state).includes(approvals[0]));
  // Simulate power loss after the write, before the post-action checkpoint.
  Object.assign(state, { pending: edit[0], tree: state.initial, history: state.history.slice(0, 2) });
  fs.writeFileSync(handle.checkpoint, JSON.stringify(state));
  const resumed = worker(scripted([read, plan, verify, ...reviews, finish])).localAgent({ ...req, resume: true });
  assert.equal((await resumed.result).status, "done");
  assert.equal(new Set(approvals).size, 2);
  assert.equal(JSON.parse(fs.readFileSync(handle.checkpoint)).history.length, 6);
});

test("denial, uncertain effects, mismatched requirements and changed tree fail closed", async t => {
  const { worker, request, gate } = fixture(t);
  gate.deny = true;
  const req = request();
  const handle = worker(async (_, policy) => {
    await assert.rejects(drive(policy, sequence.slice(0, 4)), /denied/);
  }).localAgent(req);
  assert.equal((await handle.result).pending, verify[0]);
  const resume = { ...req, resume: true };
  assert.throws(() => worker(() => {}).localAgent(resume), /outstanding/);
  assert.throws(() => worker(() => {}).localAgent({ ...resume, issue: { ...issue, body: "changed" } }), /mismatched/);
  fs.appendFileSync(path.join(req.worktree, target), "// drift");
  assert.throws(() => worker(() => {}).localAgent({ ...resume, reconciled: true }), /drift/);
});

test("a real failing fixture causes replan and needs fresh green evidence", async t => {
  const { worker, request, approvals } = fixture(t);
  const bad = [edit[0], { ...edit[1], new_text: "a * b" }];
  const repair = [edit[0], { ...edit[1], old_text: "a * b" }];
  const calls = [read, plan, bad, verify, read, plan, repair, verify, ...reviews, finish];
  const result = await worker(scripted(calls)).localAgent(request()).result;
  assert.equal(result.status, "done");
  assert.equal(result.repairs, 1);
  assert.equal(approvals.length, 2);
});

test("browser fixture goes through real snapshot and tool adapter, bounded metadata recall", async t => {
  const { worker, request } = fixture(t);
  const { createBrowserSession } = require("../../plugins/browser-automation/browser-automation");
  const { createBrowserAutomationToolSource } = require("../../plugins/browser-automation/browser-automation-tool-source");
  const page = { goto() { throw Error("no navigation"); }, title: async () => "Local fixture", url: async () => "about:blank",
    ariaSnapshot: async () => '- button "Check sum" [ref=e2]', evaluate: async fn => fn.name === "sensitiveInPage" ? null : "Fixture text" };
  const session = createBrowserSession({ page });
  const browser = createBrowserAutomationToolSource({ getSession: async () => session,
    approvalGate: { isGranted: () => true, registerExecutor() {} } });
  const localSources = { browser, sessionId: "fixture", binding: { id: "page", session, url: "about:blank" } };
  const handle = worker(async (_, policy) => {
    await assert.rejects(policy.executeTool("browser_automation__click", {}), /unavailable/);
    const raw = await policy.executeTool("browser_automation__snapshot", {});
    assert.match(raw, /Check sum/);
    const id = raw.split("history ").at(-1);
    await assert.rejects(policy.executeTool("run__recall", { id: "foreign/1" }), /expired/);
    const item = await policy.executeTool("run__recall", { id });
    assert.match(item, /historical/);
    assert.doesNotMatch(item, /Fixture text/);
    await assert.rejects(policy.executeTool("run__recall", { id }), /unavailable/);
  }, { localSources }).localAgent({ ...request(), observe: "browser", observationTarget: "page" });
  assert.equal((await handle.result).status, "paused");
  assert.doesNotMatch(fs.readFileSync(handle.checkpoint, "utf8"), /Fixture text|Check sum/);
});

test("cancelled pending sandbox token cannot execute after restart", async t => {
  const { worker, request, gate, approvals } = fixture(t);
  const req = request();
  const normal = gate.requestApproval;
  gate.requestApproval = async (_, { payload }) => {
    approvals.push(payload.nonce);
    handle.pause();
    return { status: "pending", requestId: "stale" };
  };
  const handle = worker(async (_, policy) => {
    await assert.rejects(drive(policy, sequence.slice(0, 4)), /denied/);
  }).localAgent(req);
  assert.equal((await handle.result).status, "paused");
  gate.requestApproval = normal;
  const resumed = worker(async (_, policy) => {
    await assert.rejects(gate.executors.get("self-work-sandbox-tests")({ nonce: approvals[0] }), /expired/);
    await drive(policy, [read, plan, verify]);
  }).localAgent({ ...req, resume: true, reconciled: true });
  assert.equal((await resumed.result).status, "paused");
  assert.equal(new Set(approvals).size, 2);
});

test("a missing independent verdict cannot finish or reuse previous tests", async t => {
  const { worker, request } = fixture(t);
  const handle = worker(async (_, policy) => {
    await drive(policy, sequence.slice(0, -1));
    await assert.rejects(policy.executeTool(...finish), /next phase read/);
    await assert.rejects(policy.executeTool(...finish), /unavailable/);
  }, { reviewEdit: async () => null }).localAgent(request());
  assert.equal((await handle.result).status, "paused");
});

test("protected files, oversized goals, stale sessions and conflicting runs fail closed", async t => {
  const { worker, request } = fixture(t);
  const req = request();
  const agent = worker(async () => {});
  assert.throws(() => agent.localAgent({ ...req, target: "node-bot/self-work.js" }), /Protected/);
  assert.throws(() => agent.localAgent({ ...req, issue: { ...issue, body: "x".repeat(1500) } }), /oversized/);
  const name = "desktop_control__read_screen";
  let enabled = true;
  const desktop = {
    listToolSchemas: () => enabled ? [{ function: { name } }] : [],
    observeBound: () => assert.fail("revoked source must not execute"),
  };
  const observing = { ...req, observe: "desktop", observationTarget: "window" };
  const active = worker(async (_, policy) => {
    assert.equal(policy.tools[0].function.name, name);
    assert.throws(() => active.localAgent({ ...observing, resume: true }), /EEXIST/);
    enabled = false;
    await assert.rejects(policy.executeTool(name, {}), /unavailable/);
  }, { localSources: { desktop, sessionId: "temporary", binding: { id: "window" } } });
  assert.equal((await active.localAgent(observing).result).status, "paused");
});

test("the final goal check can veto a green run", async t => {
  const { worker, request } = fixture(t);
  const runtime = scripted([...sequence]);
  const result = await worker(async (prompt, policy, opts) => {
    const review = policy.onGoalReview;
    policy.onGoalReview = verdict => {
      assert.equal(verdict.complete, true);
      review({ complete: false, missing: ["unmet requirement"] });
    };
    return runtime(prompt, policy, opts);
  }).localAgent(request()).result;
  assert.equal(result.status, "paused");
  assert.equal(result.repairs, 1);
});

test("hunks must account for both full texts and reject binary or transformed output", () => {
  const { verifyHunks } = require("../local-agent");
  const header = "diff --git a/f b/f\nindex 123..abc 100644\n--- a/f\n+++ b/f\n";
  const diff = header + "@@ -1 +1 @@\n-before\n+after\n";
  assert.equal(verifyHunks(diff, "before\n", "after\n", "f"), diff.trim());
  for (const broken of [header, header + "Binary files differ\n", diff.slice(0, -2),
    diff.replace("after", "other"), diff.replace("before", "prior"), diff.replace("-1", "-9"),
    diff + " ".repeat(6001) + "\n", diff.replace("after", "af\0ter")]) {
    assert.throws(() => verifyHunks(broken, "before\n", "after\n", "f"), /Incomplete/);
  }
  assert.throws(() => verifyHunks(diff, "before\nx\n", "after\ny\n", "f"), /Incomplete/);
});

test("competing stale recoveries serialize and a displaced owner cannot release", t => {
  const { acquireLock } = require("../local-agent");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-lock-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, "run.lock");
  fs.writeFileSync(lock, "12345:stale");
  // Force overlap at the precise old check/unlink race, without signalling any PID.
  const probe = t.mock.method(process, "kill", () => {
    assert.throws(() => acquireLock(lock, true), /EEXIST/);
    throw Object.assign(Error("dead"), { code: "ESRCH" });
  });
  const winner = acquireLock(lock, true);
  probe.mock.restore();
  assert.throws(() => acquireLock(lock, true), /EEXIST/);
  const replacement = process.pid + ":replacement";
  fs.writeFileSync(lock, replacement);
  assert.throws(() => winner.release(), /ownership/);
  assert.equal(fs.readFileSync(lock, "utf8"), replacement);
});

test("failure after actual staging preserves uncertain finish until reconciliation", async t => {
  const { worker, request, approvals } = fixture(t);
  const req = request();
  const child = require("node:child_process");
  const fault = t.mock.method(child, "execFileSync", (cmd, args, opts) => {
    const output = execFileSync(cmd, args, opts);
    if (cmd === "git" && args[0] === "add" && args[2] === target) throw Error("interrupted after add");
    return output;
  });
  const handle = worker(async (_, policy) => {
    await drive(policy, sequence.slice(0, -1));
    await assert.rejects(policy.executeTool(...finish), /failed/);
  }).localAgent(req);
  assert.equal((await handle.result).pending, finish[0]);
  fault.mock.restore();
  assert.equal(execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: req.worktree, encoding: "utf8" }).trim(), target);
  const resume = { ...req, resume: true };
  assert.throws(() => worker(() => {}).localAgent(resume), /outstanding/);
  const again = worker(scripted([read, plan, verify, ...reviews, finish])).localAgent({ ...resume, reconciled: true });
  assert.equal((await again.result).status, "done");
  assert.equal(new Set(approvals).size, 2);
});

test("bound desktop refuses active-window fallback, screenshots and changed targets", async () => {
  const { createDesktopControlToolSource } = require("../ai/desktop-control-tool-source");
  let captures = 0, verified = false, reads = 0;
  const driver = { isAvailable: () => true, readScreen: () => { captures++; },
    verifyWindow: async () => verified,
    readScreenForWindow: async id => {
      reads++;
      return { status: "ok", windowId: id, source: "accessibility_tree", elements: [], app: "fixture" };
    } };
  const source = createDesktopControlToolSource({ driver, captureScreenshot: () => { captures++; },
    sessionControl: { isEnabled: () => true, beginAction: () => ({ finish() {} }), recordAction() {} } });
  const observe = () => source.observeBound({ id: "fixture" }, "default");
  await assert.rejects(observe());
  assert.equal(reads, 0);
  verified = true;
  assert.equal((await observe()).status, "ok");
  for (const response of [{ status: "paused" }, { windowId: "other" }, { screenshot: "unsafe" }, { status: undefined }]) {
    driver.readScreenForWindow = async () => ({ status: "ok", source: "accessibility_tree", elements: [], windowId: "fixture", ...response });
    await assert.rejects(observe());
  }
  assert.equal(captures, 0);
});

test("bound browser checks page identity before and after capture and requires explicit success", async () => {
  const { createBrowserAutomationToolSource } = require("../../plugins/browser-automation/browser-automation-tool-source");
  let url = "about:blank", reads = 0;
  const session = { url: async () => url, observeFixture: async () => { reads++; return { url, elements: [] }; } };
  const browser = createBrowserAutomationToolSource({ getSession: async () => session,
    approvalGate: { isGranted: () => true, registerExecutor() {} } });
  const binding = { id: "page", session, url };
  await assert.rejects(browser.observeBound({ ...binding, session: {} }, "fixture"));
  assert.equal(reads, 0);
  await assert.rejects(browser.observeBound(binding, "fixture"));
  session.observeFixture = async () => {
    url = "about:other";
    return { status: "ok", url: "about:blank", elements: [] };
  };
  await assert.rejects(browser.observeBound(binding, "fixture"));
});

test("Git binary, custom and oversized review inputs never reach staging", async t => {
  const { worker, request } = fixture(t);
  const req = request();
  const git = (...args) => execFileSync("git", args, { cwd: req.worktree, encoding: "utf8" }).trim();
  let reviewed = 0;
  const attributes = path.resolve(req.worktree, git("rev-parse", "--git-common-dir"), "info", "attributes");
  const handle = worker(async (_, policy) => {
    await drive(policy, sequence.slice(0, 4));
    for (const attr of ["-diff", "diff=transformed", "filter=custom"]) {
      fs.writeFileSync(attributes, target + " " + attr + "\n");
      await assert.rejects(policy.executeTool(...reviews[0]), /failed/);
      assert.equal(git("diff", "--cached", "--name-only"), "");
    }
    fs.writeFileSync(attributes, "");
    const child = require("node:child_process");
    let fault = "";
    const mock = t.mock.method(child, "execFileSync", (cmd, args, opts) => {
      const output = execFileSync(cmd, args, opts);
      if (cmd !== "git" || !args.includes("--no-textconv")) return output;
      if (fault === "truncate") return output.slice(0, -3);
      if (fault === "oversize") return output + " ".repeat(6001) + "\n";
      if (fault === "transform") return output.replace("a + b", "a * b");
      return output;
    });
    for (fault of ["truncate", "oversize", "transform"]) {
      await assert.rejects(policy.executeTool(...reviews[0]), /failed/);
    }
    fault = "";
    await drive(policy, reviews);
    fault = "transform";
    await assert.rejects(policy.executeTool(...finish), /failed/);
    mock.mock.restore();
    assert.equal(git("diff", "--cached", "--name-only"), "");
  }, { reviewEdit: async () => { reviewed++; return { verdict: "holds" }; } }).localAgent(req);
  assert.equal((await handle.result).status, "paused");
  assert.equal(reviewed, 0);
});

function realGate(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-approvals-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return require("../approval-gate").createApprovalGate({ dataDir });
}

async function pendingButton(gate) {
  for (let i = 0; i < 200; i++) {
    const pending = gate.listPending().find(p => p.actionType === "local-agent-interaction");
    if (pending) return pending;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw Error("Approval did not arrive");
}

function buttonRun(ctx, req, sources, gate, events) {
  return ctx.worker(async (_, policy) => {
    await policy.executeTool(policy.tools[0].function.name, {});
    assert.equal(policy.tools[0].function.name, "run__press_button");
    try {
      await policy.executeTool("run__press_button", {});
      assert.equal(policy.tools[0].function.name, read[0]);
    } catch (error) {
      assert.match(error.message, /Action failed/);
    }
  }, { approvalGate: gate, localSources: sources, onAgentFailure: async event => {
    events.push(event);
    throw Error("observer isolated");
  } }).localAgent(req);
}

const liveFixture = process.env.MANA_OWNED_FIXTURES === "1" ? test : nodeTest.skip;
liveFixture("owned HWND accepts only one explicitly approved activation", async t => {
  const ctx = fixture(t), gate = realGate(t), events = [];
  const window = await require("./fixtures/owned-window").ownedWindow();
  t.after(() => window.close());
  const sessionControl = require("../desktop-control-session").createDesktopControlSession({ approvalGate: gate });
  sessionControl.setEnabled("fixture", true);
  sessionControl.allowApp("fixture", "OwnedFixture");
  const desktop = require("../ai/desktop-control-tool-source").createDesktopControlToolSource({
    driver: window.driver, sessionControl, sessionId: "fixture",
  });
  const binding = { id: window.id, button: "Increment" };
  const handle = buttonRun(ctx, { ...ctx.request(), observe: "desktop", observationTarget: binding.id,
    button: binding.button }, { sessionId: "fixture", desktop, binding }, gate, events);
  const item = await pendingButton(gate);
  assert.equal(item.forceReview, true);
  assert.equal(await window.count(), 0);
  await assert.rejects(gate.decide(item.id, "always-allow"), /one-time/);
  await gate.decide(item.id, "allow-once");
  await handle.result;
  assert.deepEqual(events, []);
  assert.equal(await window.count(), 1);
  assert.equal(await gate.decide(item.id, "allow-once"), null);
});

liveFixture("fresh headless browser uses exact approved DOM node, expiry and cancellation", async t => {
  const ctx = fixture(t), gate = realGate(t), events = [];
  const chromium = require("playwright-core").chromium;
  const chrome = await chromium.launch({ headless: true, chromiumSandbox: true,
    executablePath: process.env.MANA_FIXTURE_CHROME || "C:/Program Files/Google/Chrome/Application/chrome.exe",
    args: ["--disable-gpu", "--disable-background-networking", "--disable-sync", "--disable-extensions",
      "--disable-component-update", "--host-resolver-rules=MAP * ~NOTFOUND"] });
  t.after(() => chrome.close());
  const context = await chrome.newContext({ offline: true, serviceWorkers: "block" });
  await context.route("**/*", route => route.abort());
  const page = await context.newPage();
  let revokeDuringValidation = false;
  const query = page.$.bind(page);
  page.$ = async selector => {
    const element = await query(selector);
    const evaluate = element.evaluate.bind(element);
    element.evaluate = async (...args) => {
      const result = await evaluate(...args);
      if (revokeDuringValidation) {
        revokeDuringValidation = false;
        gate.clearSessionGrants();
      }
      return result;
    };
    return element;
  };
  const session = require("../../plugins/browser-automation/browser-automation").createBrowserSession({ page, localAgentTarget: "page" });
  const { createBrowserAutomationToolSource, APPROVAL_ACTION_TYPE } = require("../../plugins/browser-automation/browser-automation-tool-source");
  const browser = createBrowserAutomationToolSource({ getSession: async () => session, approvalGate: gate });
  const grant = await gate.requestApproval(APPROVAL_ACTION_TYPE, { summary: "Disposable fixture browser" });
  await gate.decide(grant.requestId, "allow-session");
  const binding = { id: "page", button: "Increment", url: "about:blank", session };
  for (const mode of ["deny", "cancel", "expire", "replace", "allow", "revoke"]) {
    await page.setContent('<button type="button" id="Increment" onclick="window.count++">Increment</button><script>window.count=0</script>');
    const handle = buttonRun(ctx, { ...ctx.request(), observe: "browser", observationTarget: "page",
      button: "Increment", approvalMs: mode === "expire" ? 300 : 10000 }, { sessionId: "fixture", browser, binding }, gate, events);
    const item = await pendingButton(gate);
    if (mode === "replace") await page.evaluate(() => { const b = document.querySelector("button"); b.replaceWith(b.cloneNode(true)); });
    if (mode === "revoke") {
      // Withdraw while the original DOM handle is being validated, after approval.
      revokeDuringValidation = true;
    }
    if (mode === "cancel") handle.stop();
    else if (mode !== "expire") await gate.decide(item.id, mode === "deny" ? "deny" : "allow-once");
    await handle.result;
    assert.equal(await gate.decide(item.id, "allow-once"), null);
    assert.equal(await page.evaluate(() => window.count), mode === "allow" ? 1 : 0);
  }
  assert.deepEqual(events.map(e => e.code), ["approval_denied", "cancelled", "approval_expired", "target_changed", "target_changed"]);
  for (const e of events) {
    assert.deepEqual(Object.keys(e).sort(), ["code", "evidenceRefs", "phase", "runId", "stepId"]);
    assert.equal(e.phase, "interact");
    assert.equal(e.stepId, e.runId + "/2");
    assert.deepEqual(e.evidenceRefs, [e.runId + "/1"]);
  }
});

test("process death after dispatch releases OS lock and requires explicit resolution before restart", async t => {
  const ctx = fixture(t);
  const req = { ...ctx.request(), observe: "browser", observationTarget: "page", button: "Increment" };
  const binding = { id: "page", button: "Increment" };
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "agent-crash-"));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const config = path.join(data, "config");
  fs.writeFileSync(config, JSON.stringify({ req, binding }));
  const child = require("node:child_process").spawnSync(process.execPath,
    [path.join(__dirname, "fixtures/agent-crash.js"), config, data], { windowsHide: true, timeout: 20000, encoding: "utf8" });
  assert.equal(child.status, 76, child.stderr);
  const checkpoint = fs.readFileSync(path.join(data, "checkpoint"), "utf8");
  assert.equal(JSON.parse(fs.readFileSync(checkpoint)).pending, "run__press_button");
  const lock = checkpoint + ".lock";
  fs.mkdirSync(lock + ".guard");
  const browser = {
    listToolSchemas: () => [{ function: { name: "browser_automation__snapshot" } }],
    observeBound: async () => ({ status: "ok", target: binding.id, source: "browser", text: "fixture" }),
    prepareBoundButton: async () => assert.fail("must not replay"),
  };
  const sw = ctx.worker(async (_, policy) => {
    await policy.executeTool("browser_automation__snapshot", {});
    assert.equal(policy.tools[0].function.name, read[0]);
    await assert.rejects(policy.executeTool("run__press_button", {}), /unavailable/);
  }, { localSources: { browser, binding, sessionId: "fixture" } });
  const resume = { ...req, resume: true, reconciled: true };
  assert.throws(() => sw.localAgent(resume), /uncertain/);
  assert.equal(fs.readFileSync(path.join(data, "effect"), "utf8"), "once");
  const recovered = sw.localAgent({ ...resume, interactionResolution: "applied" });
  assert.equal((await recovered.result).status, "paused");
  assert.equal(fs.existsSync(lock + ".guard"), false);
  assert.equal(fs.existsSync(lock), false);
});

test("server local agent host is strictly opt-in and local-only", () => {
  const { createApp } = require("../server");
  const env = { ...process.env, MANA_LOCAL_AGENT: "0", MANA_LOCAL_ONLY: "0", MANA_LAUNCHER_LOCAL_ONLY: "0" };
  assert.equal(createApp({ env }).locals.localAgentHost, undefined);
  assert.throws(() => createApp({ env: { ...env, MANA_LOCAL_AGENT: "1" } }), /requires local-only/);
  const injected = { ...env, MANA_LOCAL_AGENT: "1", MANA_LOCAL_ONLY: "1" };
  assert.throws(() => createApp({ env: injected }), /installed process network guard/);
  const prior = process.env.MANA_LOCAL_ONLY;
  try {
    process.env.MANA_LOCAL_ONLY = "1";
    assert.throws(() => createApp({ env: injected }), /installed process network guard/);
  } finally {
    if (prior === undefined) delete process.env.MANA_LOCAL_ONLY;
    else process.env.MANA_LOCAL_ONLY = prior;
  }
});

test("combined host persists one failure draft through restart, repair, review and revocation", async t => {
  process.env.MANA_LOCAL_ONLY = "1";
  require("../local-only").installLocalOnlyGuard();
  const { createApp } = require("../server");
  const { ACTION } = require("../agent-failure-proposals");
  const ctx = fixture(t), req = ctx.request();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "combined-agent-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const requests = [], approvals = new Set();
  function open(runToolAwareReply) {
    const gate = require("../approval-gate").createApprovalGate({ dataDir });
    const ask = gate.requestApproval;
    gate.requestApproval = async (name, options) => {
      requests.push(name);
      assert.ok([ACTION, "self-work-sandbox-tests"].includes(name));
      assert.equal(options.forceReview, true);
      if (name === ACTION) return ask(name, options);
      const pending = await ask(name, options);
      approvals.add(options.payload.nonce);
      return gate.decide(pending.requestId, "allow-once");
    };
    const app = createApp({
      approvalGate: gate, localAgentDataDir: dataDir, localAgentRuntime: { runToolAwareReply }, isGaming: () => false,
      env: { ...process.env, MANA_LOCAL_ONLY: "1", MANA_LOCAL_AGENT: "1" }, reviewEdit: async () => ({ verdict: "holds" }),
    });
    const host = app.locals.localAgentHost;
    t.after(() => host.close());
    return { ...host, gate };
  }
  const bad = [edit[0], { ...edit[1], new_text: "a * b" }];
  const first = open(async (_, policy) => drive(policy, [read, plan, bad, verify]));
  const job = first.localAgent(req);
  assert.equal((await job.result).status, "paused");
  await tick();
  const checkpoint = JSON.parse(fs.readFileSync(job.checkpoint));
  const [row] = first.proposals.list();
  assert.equal(row.evidence.code, "test_failed");
  assert.equal(row.status, "needs-review");
  assert.deepEqual(row.evidence.refs, [1, 2, 3]);
  assert.equal(first.proposals.reviewedDraft(row.id), null);
  const [stale] = first.gate.listPending();
  assert.equal(stale.actionType, ACTION);
  const repair = [edit[0], { ...edit[1], old_text: "a * b" }];
  // A fresh process must be refused while the server owns the store. After
  // shutdown it must see the persisted draft and no inherited decision.
  const probe = () => JSON.parse(execFileSync(process.execPath, ["-e",
    "const dataDir = process.argv[1];" +
    "const approvalGate = require('./approval-gate').createApprovalGate({dataDir});" +
    "try { const host = require('./local-agent-host').createLocalAgentHost({dataDir,approvalGate});" +
    "console.log(JSON.stringify([host.proposals.list()[0].status,approvalGate.listPending().length]));" +
    "host.proposals.close(); } catch(e) {console.log(JSON.stringify(e.message));}", dataDir],
    { cwd: path.join(__dirname, ".."), encoding: "utf8", windowsHide: true, timeout: 15000 }));
  assert.equal(probe(), "AGENT_DIRECTORY_BUSY");
  await first.close();
  assert.throws(() => first.proposals.list(), /AGENT_HOST_CLOSED/);
  assert.throws(() => first.localAgent(req), /closed/);
  assert.deepEqual(first.gate.listPending(), []);
  assert.deepEqual(probe(), ["needs-review", 0]);
  const next = open(scripted([read, plan, repair, verify, ...reviews, finish]));
  const replay = { runId: checkpoint.id, stepId: checkpoint.id + "/4", phase: "terminal",
    code: "test_failed", evidenceRefs: checkpoint.history.slice(0, 3).map(h => h.id) };
  assert.equal((await next.proposals.onAgentFailure(replay)).status, "duplicate");
  assert.deepEqual(next.gate.listPending(), []);
  assert.equal((await next.localAgent({ ...req, resume: true }).result).status, "done");
  assert.equal(approvals.size, 2);
  assert.equal(next.proposals.list().length, 1);
  assert.equal(next.proposals.reviewedDraft(row.id), null);
  const fixed = fs.readFileSync(path.join(req.worktree, target), "utf8");
  assert.equal(fixed, source.replace("-", "+"));
  assert.equal(next.proposals.review(row.id), true);
  await tick();
  const [review] = next.gate.listPending();
  assert.equal(review.actionType, ACTION);
  assert.notEqual(review.payload.generation, stale.payload.generation);
  await next.gate.decide(review.id, "allow-once");
  assert.ok(next.proposals.reviewedDraft(row.id));
  assert.equal(await next.proposals.rollback(row.id), true);
  assert.equal(next.proposals.reviewedDraft(row.id), null);
  assert.equal(await first.gate.decide(stale.id, "allow-once"), null);
  assert.equal((await next.proposals.onAgentFailure(replay)).status, "duplicate");
  assert.equal(next.proposals.list()[0].status, "revoked");
  assert.equal(fs.readFileSync(path.join(req.worktree, target), "utf8"), fixed);
  assert.deepEqual(requests, ["self-work-sandbox-tests", ACTION, "self-work-sandbox-tests", ACTION]);
  assert.deepEqual(next.gate.listPending(), []);
  assert.equal(probe(), "AGENT_DIRECTORY_BUSY");
  await next.close();
  assert.deepEqual(probe(), ["revoked", 0]);
  assert.deepEqual(fs.readdirSync(dataDir).filter(n => !/audit|sqlite/i.test(n)), ["agent-failure-proposals.json"]);
});

test("loopback shutdown waits for cancelled approval, ownership and cleanup before exit", async t => {
  process.env.MANA_LOCAL_ONLY = "1";
  const local = require("../local-only");
  local.installLocalOnlyGuard();
  const admin = require("./helpers").useTestAdminToken();
  const { createApp, createManaHttpServer } = require("../server");
  const { request } = fixture(t);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-listener-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const gate = realGate(t), paused = Promise.withResolvers(), release = Promise.withResolvers();
  const events = [];
  const app = createApp({
    env: { ...process.env, MANA_LOCAL_AGENT: "1" }, localAgentDataDir: dataDir, approvalGate: gate,
    isGaming: () => false, reviewEdit: async () => assert.fail("must not review"),
    localAgentRuntime: { async runToolAwareReply(_, policy, opts) {
      opts.extraMessages.signal.addEventListener("abort", paused.resolve, { once: true });
      await drive(policy, [read, plan, edit]);
      await assert.rejects(policy.executeTool(...verify), /failed/);
      await release.promise;
      events.push("settled");
    } },
  });
  const host = app.locals.localAgentHost;
  const server = createManaHttpServer(app);
  t.after(async () => {
    release.resolve();
    await host.close();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  const closeStore = host.proposals.close;
  host.proposals.close = () => { events.push("released"); closeStore(); };
  t.mock.method(require("../../plugins/browser-automation"), "closeSession", async () => events.push("browser"));
  const exited = Promise.withResolvers();
  t.mock.method(process, "exit", code => { events.push("exit"); exited.resolve(code); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const req = request();
  const fetch = globalThis.fetch;
  try {
    globalThis.fetch = () => assert.fail("no fetch");
    assert.throws(() => host.localAgent(req), /network guard/);
  } finally { globalThis.fetch = fetch; }
  const run = host.localAgent(req);
  for (let i = 0; !gate.listPending().length && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 25));
  const [pending] = gate.listPending();
  assert.equal(pending.actionType, "self-work-sandbox-tests");
  const response = admin("http://127.0.0.1:" + server.address().port + "/admin/shutdown", { method: "POST" });
  await Promise.race([paused.promise, response.then(r => { throw Error("Early response " + r.status); })]);
  const closing = host.close();
  assert.equal(host.close(), closing);
  assert.throws(() => host.localAgent(req), /closed/);
  const listener = () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  const listeners = [listener(), listener()];
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.deepEqual(gate.listPending(), []);
  assert.equal(await gate.decide(pending.id, "allow-once"), null);
  assert.deepEqual(events, []);
  assert.deepEqual(host.proposals.list(), []);
  release.resolve();
  await closing;
  assert.equal((await run.result).status, "paused");
  assert.equal((await response).status, 200);
  await Promise.all(listeners);
  assert.equal(await exited.promise, 0);
  assert.deepEqual(events, ["settled", "released", "browser", "exit"]);
  assert.throws(() => host.proposals.list(), /AGENT_HOST_CLOSED/);
  const again = createApp({ env: { ...process.env, MANA_LOCAL_AGENT: "1" },
    localAgentDataDir: dataDir, approvalGate: realGate(t) });
  assert.deepEqual(again.locals.localAgentHost.proposals.list(), []);
  await again.locals.localAgentHost.close();
});
