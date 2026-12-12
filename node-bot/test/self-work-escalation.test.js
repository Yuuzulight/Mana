// #1406: when her own attempts fail, DeepSeek runs her loop, one tier at a
// time, from a clean worktree with the facts of her attempts; capped per
// issue and per day, held at peak price unless I say go ahead, metered,
// and never kept as training data.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { execFileSync } = require("node:child_process");

const { createSelfWork } = require("../self-work");
const { createEscalation } = require("../self-work-escalation");
const { createApiSpending } = require("../api-spending");
const { DRAFT_APPROVAL } = require("../self-work-drafts");
const { approvingDrafts, fakeGitOrigin, useLocalOrigin, isDraftCreate, draftFields, fakePull } = require("./fixtures/self-work-drafts");

// Wednesday 2026-10-07: 02:00 UTC is DeepSeek's peak, 12:00 UTC isn't.
const PEAK = new Date("2026-10-07T02:00:00Z");
const OFF = new Date("2026-10-07T12:00:00Z");
const ON = { enabled: true, baseUrl: "https://api.deepseek.test", apiKey: "sk-test" };

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "mana-escalation-"));
const bases = [];
test.after(() => bases.forEach((b) => fs.rmSync(b, { recursive: true, force: true })));

const CLAUDE_ON = { MANA_CLAUDE_CODE: "1" };

function escalation({ settings = ON, env = {}, at = OFF, file } = {}) {
  let now = at;
  const e = createEscalation({ file: file || path.join(tmp(), "esc.json"), settings: () => settings, env, now: () => now });
  return { e, setNow: (d) => (now = d) };
}

test("unavailable: switched off, no key, or local-only", () => {
  assert.match(escalation({ settings: { ...ON, enabled: false } }).e.unavailable(), /switched off/);
  assert.match(escalation({ settings: { ...ON, apiKey: "" } }).e.unavailable(), /no DeepSeek key/);
  assert.match(escalation({ env: { MANA_LOCAL_ONLY: "1" } }).e.unavailable(), /local-only/);
  assert.equal(escalation().e.unavailable(), null);
});

test("one run per tier per issue until my retry; 5 a day; go ahead lets one through", () => {
  const { e } = escalation({ settings: { ...ON, models: ["deepseek-flash", "deepseek-v4-pro"] } });
  const [flash, pro] = e.tiers;
  e.begin(7, flash);
  assert.deepEqual(e.tiersLeft(7).map((t) => t.id), ["pro"]);
  e.begin(7, pro);
  assert.deepEqual(e.tiersLeft(7), []);
  e.reset(7);
  assert.equal(e.tiersLeft(7).length, 2, "my retry gives the tiers back");
  // #7's two runs count toward the day too.
  for (const n of [8, 9]) e.begin(n, flash);
  assert.equal(e.gate(11).ok, true);
  e.begin(11, flash); // 5 runs today, 5 allowed
  const capped = e.gate(12);
  assert.equal(capped.kind, "day");
  assert.match(capped.why, /go ahead on #12/);
  e.goAhead(12);
  assert.equal(e.gate(12).ok, true);
  e.begin(12, flash);
  assert.equal(e.gate(12).ok, false, "the go ahead is used up");
});

test("peak price holds it with the facts until off-peak or my go ahead; it survives a restart", () => {
  const file = path.join(tmp(), "esc.json");
  const { e, setNow } = escalation({ at: PEAK, file });
  const g = e.gate(7);
  assert.equal(g.kind, "peak");
  assert.match(g.why, /half price from .+go ahead on #7/);
  e.hold(7, "Attempt 1: not finished", g.kind);
  assert.equal(e.waitingNow(7), true);
  const again = createEscalation({ file, settings: () => ON, env: {}, now: () => PEAK });
  assert.equal(again.held(7).facts, "Attempt 1: not finished");
  setNow(OFF);
  assert.equal(e.waitingNow(7), false, "off-peak: the idle picker may take it");
  again.goAhead(7);
  assert.equal(again.gate(7).ok, true);
});

// --- Through self-work, with a fake DeepSeek ---

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
}
const read = (file) => fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");

function makeRepos() {
  const base = tmp();
  bases.push(base);
  const origin = path.join(base, "origin.git");
  const live = path.join(base, "live");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, live);
  git(live, "config", "user.name", "Test");
  git(live, "config", "user.email", "test@example.com");
  fs.mkdirSync(path.join(live, "node-bot", "test"), { recursive: true });
  fs.writeFileSync(path.join(live, "node-bot", "util.js"), "function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n");
  fs.writeFileSync(path.join(live, ".gitignore"), "node_modules\n");
  git(live, "add", "-A");
  git(live, "commit", "-q", "-m", "init");
  git(live, "push", "-q", "origin", "main");
  return { base, live, worktrees: path.join(base, "worktrees") };
}

function fakeExec(ghCalls) {
  const { execFile } = require("node:child_process");
  return (cmd, args, { cwd }) =>
    new Promise((resolve) => {
      const fakeOrigin = fakeGitOrigin(cmd, args);
      if (fakeOrigin) return resolve(fakeOrigin);
      if (cmd === "gh") {
        ghCalls.push(args);
        const out =
          args[0] === "issue" && args[1] === "view"
            ? JSON.stringify({ number: 7, title: "Fix the add helper", body: "add() subtracts.", state: "OPEN", labels: [{ name: "mana-task" }], author: { login: "Yuuzulight" } })
            : isDraftCreate(args)
              ? JSON.stringify(fakePull(cwd, args, git))
              : args[0] === "api" && args.includes("repos/x/y/pulls")
                ? "[]"
              : args[0] === "api"
                ? "Yuuzulight\n"
                : args[0] === "pr" && args[1] === "list"
                  ? "[]"
                  : "";
        return resolve({ code: 0, stdout: out, stderr: "" });
      }
      execFile(cmd, useLocalOrigin(cmd, args, cwd, git), { cwd, windowsHide: true }, (err, stdout, stderr) => resolve({ code: err ? err.code || 1 : 0, stdout: String(stdout), stderr: String(stderr) }));
    });
}

const FIXED = "function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n";
// #1467: found first, then named in the plan.
const find = ["self_work__files", { contains: "util.js" }];
const plan = ["self_work__plan", { steps: ["Make add() add", "Test it"], files: ["node-bot/util.js: add() lives here"], no_test: "scripted" }];
const fix = ["coding__propose_edit", { path: "node-bot/util.js", old_text: "return a - b;", new_text: "return a + b;" }];
const runTests = ["coding__run_tests", { path: "node-bot/test/util.test.js" }];
const reviews = ["correctness", "edge cases", "scope"].map((pass) => ["self_work__review", { pass }]);
const finish = ["session_goal__finish", { reason: "done" }];
const gotNowhere = [[], "Not done yet: I couldn't find it."];
const passes = [[find, plan, fix, runTests, ...reviews, finish], "I made add() add."];
const usage = { prompt_tokens: 1000, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200, completion_tokens: 100, completion_tokens_details: { reasoning_tokens: 40 } };

async function play(policy, calls, seen) {
  for (const [name, args] of calls) {
    try {
      seen.push({ name, result: await policy.executeTool(name, args) });
    } catch (e) {
      seen.push({ name, error: e.message });
    }
  }
}

// #1406: a stand-in for Claude Code (the runner her loop drives) and for her
// approval gate. claude: [calls, answer, extra] per handoff, in order.
function claudeSide({ claude = [], approve = true, available = null } = {}) {
  const asked = [];
  const calls = [];
  const executors = {};
  let n = 0;
  return {
    asked,
    calls,
    gate: {
      registerExecutor: (type, fn) => (executors[type] = fn),
      requestApproval: async (type, request) => {
        if (type === DRAFT_APPROVAL) {
          assert.equal(request.forceReview, true);
          return { status: "approved", result: await executors[type](request.payload) };
        }
        asked.push({ type, summary: request.summary });
        return approve ? { status: "approved", result: await executors[type](request.payload) } : { status: "blocked", reason: "you said no" };
      },
      listPending: () => [],
    },
    available: async () => available,
    runner: (worktree) => async (prompt, policy, opts) => {
      const [script, answer, extra] = claude[n++] || [[], "Not done yet."];
      calls.push({ worktree, prompt, opts, before: read(path.join(worktree, "node-bot", "util.js")) });
      await play(policy, script, []);
      return { content: answer, rounds: script.length, messages: null, ...extra };
    },
  };
}

// local: her loop's scripts; remote: { model: script } for each tier.
function setup({ local = [gotNowhere], remote = {}, at = OFF, settings = ON, testsPass = () => true, escEnv = {}, claude = null } = {}) {
  const repos = makeRepos();
  const ghCalls = [];
  const seen = [];
  const remoteCalls = [];
  const events = [];
  const saved = [];
  let i = 0;
  const runLoop = async (prompt, policy) => {
    const [calls, answer] = local[i++] || gotNowhere;
    seen.push({ who: "local", prompt });
    await play(policy, calls, seen);
    return { content: answer };
  };
  const remoteLoop = (config) => {
    remoteCalls.push({ model: config.model, thinking: config.thinking, apiKey: config.apiKey });
    return async (prompt, policy) => {
      const [calls, answer] = remote[config.model] || gotNowhere;
      seen.push({ who: config.model, prompt });
      config.onResponse({ usage, choices: [{ message: { reasoning_content: `${config.model} thinking it over` } }] });
      await play(policy, calls, seen);
      return { content: answer };
    };
  };
  const spending = createApiSpending({ file: path.join(repos.base, "spending.json"), now: () => at });
  const { e, setNow } = escalation({ at, settings, env: escEnv, file: path.join(repos.base, "esc.json") });
  const sw = createSelfWork({
    repoRoot: repos.live,
    worktreesDir: repos.worktrees,
    exec: fakeExec(ghCalls),
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MANA_SELF_WORK_ATTEMPTS: "1" },
    reviewEdit: async () => null,
    runLoop,
    escalation: e,
    remoteLoop,
    approvalGate: approvingDrafts(repos),
    ...(claude ? { claudeRunner: claude.runner, claudeAvailable: claude.available, approvalGate: claude.gate } : {}),
    spending,
    traces: { enabled: () => true, save: (rec) => (saved.push(rec), { saved: true }), mark: () => {} },
    runTests: async () => {
      const ok = testsPass();
      return { exitCode: ok ? 0 : 1, timedOut: false, output: ok ? "ok" : "not ok 1 - add adds\n# fail 1" };
    },
    onEvent: (run, text, notice) => events.push({ text, notice }),
    ramPercent: () => 50,
  });
  const runIssue = async () => {
    assert.equal((await sw.start(7)).ok, true);
    await sw._current().done;
    return sw.status();
  };
  return { repos, sw, e, setNow, ghCalls, seen, remoteCalls, events, saved, spending, runIssue };
}

test("her attempt fails, Flash passes: the PR says so, it's metered, and it isn't a training record", async () => {
  const s = setup({ remote: { "deepseek-flash": passes } });
  const status = await s.runIssue();
  assert.equal(status.state, "pr-open", status.step);
  assert.deepEqual(s.remoteCalls, [{ model: "deepseek-flash", thinking: true, apiKey: "sk-test" }]);
  const flashPrompt = s.seen.find((x) => x.who === "deepseek-flash").prompt;
  assert.match(flashPrompt, /Earlier attempts at this issue didn't pass\. What they found:/);
  assert.equal(read(path.join(s.repos.worktrees, "mana-7", "node-bot", "util.js")), FIXED);
  const create = s.ghCalls.find(isDraftCreate);
  assert.match(draftFields(create).body, /came from DeepSeek Flash \(deepseek-flash\) running my self-work loop/);
  assert.deepEqual(s.saved, [], "a remote model's run is never training data");
  assert.equal(s.spending.summary().total.byUse["self-work"].cacheHit, 800);
  assert.match(status.step, /DeepSeek Flash: 1k in \(1k cached\), 0k out|DeepSeek Flash: 1k in/);
  assert.equal(fs.existsSync(path.join(s.repos.worktrees, "self-work-reasoning")), false, "a passing tier keeps no reasoning");
});

test("Flash fails, Pro passes: Pro hears what Flash tried, and Flash's reasoning is kept", async () => {
  let call = 0;
  // Her run is unjudged; Flash's tests fail; Pro's pass.
  const s = setup({
    remote: { "deepseek-flash": [[find, plan, fix, runTests, ...reviews, finish], "Done, I think."], "deepseek-v4-pro": passes },
    settings: { ...ON, models: ["deepseek-flash", "deepseek-v4-pro"] },
    testsPass: () => ++call > 2,
  });
  const status = await s.runIssue();
  assert.equal(status.state, "pr-open", status.step);
  assert.deepEqual(s.remoteCalls.map((c) => c.model), ["deepseek-flash", "deepseek-v4-pro"]);
  assert.match(s.seen.find((x) => x.who === "deepseek-v4-pro").prompt, /DeepSeek Flash's try: /);
  const kept = fs.readdirSync(path.join(s.repos.worktrees, "self-work-reasoning"));
  assert.equal(kept.length, 1);
  assert.match(kept[0], /^7-flash-/);
  assert.match(fs.readFileSync(path.join(s.repos.worktrees, "self-work-reasoning", kept[0]), "utf8"), /deepseek-flash thinking it over/);
});

test("at peak it holds, then my go ahead runs DeepSeek straight away without her attempts again", async () => {
  const s = setup({ at: PEAK, remote: { "deepseek-flash": passes } });
  const first = await s.runIssue();
  assert.equal(first.state, "waiting", first.step);
  assert.match(first.step, /half price from/);
  assert.deepEqual(s.remoteCalls, []);
  assert.equal(s.e.waitingNow(7), true);
  const localRuns = s.seen.filter((x) => x.who === "local").length;
  s.e.goAhead(7);
  const second = await s.runIssue();
  assert.equal(second.state, "pr-open", second.step);
  assert.equal(s.seen.filter((x) => x.who === "local").length, localRuns, "no second round of her own attempts");
  assert.equal(s.e.held(7), null);
});

test("switched off: no remote call, and her run ends as it would have", async () => {
  const s = setup({ settings: { ...ON, enabled: false }, remote: { "deepseek-flash": passes } });
  const status = await s.runIssue();
  assert.notEqual(status.state, "pr-open");
  assert.deepEqual(s.remoteCalls, []);
});

// #1441: the models I pick in Settings, on any provider.
test("tiers: DeepSeek's Flash until I pick; another provider's are mine to pick, without DeepSeek's thinking switch", () => {
  const { tiersFor } = require("../self-work-escalation");
  // The 2026-10-16 bench: Pro solved one more case than Flash for five times the cost, so it isn't in the default chain.
  assert.deepEqual(tiersFor({ preset: "deepseek" }).map((t) => t.id), ["flash"]);
  assert.deepEqual(tiersFor({ preset: "deepseek", models: ["deepseek-flash", "deepseek-v4-pro"] }).map((t) => t.id), ["flash", "pro"]);
  assert.deepEqual(tiersFor({ preset: "deepseek", models: ["deepseek-v4-pro"] }).map((t) => t.id), ["pro"]);
  assert.deepEqual(tiersFor({ preset: "openrouter" }), []);
  const [first, second] = tiersFor({ preset: "openrouter", models: ["qwen/qwen3-coder", "openai/gpt-5"] });
  assert.deepEqual([first.model, first.thinking, second.label], ["qwen/qwen3-coder", null, "openai/gpt-5"]);
});

test("another provider: its own key wording, a local one needs none, no models picked says so, and no peak hold", () => {
  const other = { enabled: true, preset: "openrouter", label: "OpenRouter", needsKey: true, models: ["qwen/qwen3-coder"], baseUrl: "https://openrouter.test", apiKey: "" };
  assert.match(escalation({ settings: other }).e.unavailable(), /no OpenRouter key/);
  assert.equal(escalation({ settings: { ...other, preset: "lmstudio", label: "LM Studio", needsKey: false } }).e.unavailable(), null);
  assert.match(escalation({ settings: { ...other, apiKey: "sk-or", models: [] } }).e.unavailable(), /no OpenRouter model is picked/);
  assert.equal(escalation({ settings: { ...other, apiKey: "sk-or" }, at: PEAK }).e.gate(7).ok, true);
});

test("finish and stats: per model, runs with an outcome, passes and cost", () => {
  const { e } = escalation({ settings: { ...ON, models: ["deepseek-flash", "deepseek-v4-pro"] } });
  const [flash, pro] = e.tiers;
  e.begin(7, flash);
  e.finish(7, flash, { passed: false, usd: 0.04 });
  e.begin(7, pro);
  e.finish(7, pro, { passed: true, usd: 0.3 });
  e.begin(8, flash);
  e.finish(8, flash, { passed: true, usd: null });
  e.begin(9, flash); // still running: not counted
  assert.deepEqual(e.stats(), [
    { model: "deepseek-flash", runs: 2, passed: 1, usd: null },
    { model: "deepseek-v4-pro", runs: 1, passed: 1, usd: 0.3 },
  ]);
});

// #1406: Claude Code, the last step: after Flash fails, asked for first.
test("tiers: Claude Code comes last when switched on, with its model; it counts toward the day and isn't held at DeepSeek's peak", () => {
  const { tiersFor } = require("../self-work-escalation");
  assert.deepEqual(tiersFor({ preset: "deepseek" }, {}).map((t) => t.id), ["flash"]);
  const [, claude] = tiersFor({ preset: "deepseek" }, CLAUDE_ON);
  assert.deepEqual([claude.id, claude.model, claude.agent, claude.label], ["claude", "sonnet", true, "Claude Code (sonnet)"]);
  assert.equal(tiersFor({ preset: "deepseek" }, { ...CLAUDE_ON, MANA_CLAUDE_CODE_MODEL: "opus" })[1].model, "opus");
  const { e } = escalation({ env: CLAUDE_ON, at: PEAK });
  const tier = e.tiers.find((t) => t.agent);
  assert.equal(e.gate(7, tier).ok, true, "DeepSeek's price hours don't apply to her subscription");
  assert.equal(e.gate(7).ok, false);
  for (const n of [1, 2, 3, 4, 5]) e.begin(n, tier);
  assert.equal(e.gate(7, tier).kind, "day");
});

const flashTries = [[find, plan, ["coding__propose_edit", { path: "node-bot/util.js", old_text: "return a - b;", new_text: "return a - b; // flash" }], runTests, ...reviews, finish], "Done, I think."];
const claudeFixes = [[["coding__propose_edit", { path: "node-bot/util.js", old_text: "return a - b; // flash", new_text: "return a + b;" }], runTests, ...reviews, finish], "I fixed DeepSeek's change."];

test("Flash fails: she asks first, then Claude Code picks up Flash's attempt with the brief, and its pass opens the PR", async () => {
  const claude = claudeSide({ claude: [claudeFixes] });
  const s = setup({ remote: { "deepseek-flash": flashTries }, escEnv: CLAUDE_ON, claude, testsPass: () => claude.calls.length > 0 && !/a - b/.test(read(path.join(s.repos.worktrees, "mana-7", "node-bot", "util.js"))) });
  const status = await s.runIssue();
  assert.equal(claude.asked.length, 1);
  assert.equal(claude.asked[0].type, "self-work-claude");
  assert.match(claude.asked[0].summary, /#7/);
  assert.match(claude.asked[0].summary, /DeepSeek Flash/);
  assert.match(claude.asked[0].summary, /sonnet/);
  assert.match(claude.asked[0].summary, /five-hour/);
  assert.equal(claude.calls.length, 1);
  assert.match(claude.calls[0].before, /return a - b; \/\/ flash/, "Claude starts from Flash's worktree, not a reset one");
  assert.match(claude.calls[0].prompt, /DeepSeek Flash's try: /);
  assert.match(claude.calls[0].prompt, /DeepSeek Flash's change is in your worktree/);
  assert.equal(claude.calls[0].opts.cancelled?.(), false, "the runner can see her Stop");
  assert.equal(status.state, "pr-open", status.step);
  assert.equal(read(path.join(s.repos.worktrees, "mana-7", "node-bot", "util.js")), FIXED);
  const create = s.ghCalls.find(isDraftCreate);
  assert.match(draftFields(create).body, /came from Claude Code \(sonnet\) running my self-work loop/);
  assert.equal(s.e.stats().find((x) => x.model === "sonnet").passed, 1);
});

test("declined: nothing goes to Claude, her own attempt is put back, and the run ends as it would have", async () => {
  const claude = claudeSide({ claude: [claudeFixes], approve: false });
  const s = setup({ remote: { "deepseek-flash": flashTries }, escEnv: CLAUDE_ON, claude, testsPass: () => false });
  const status = await s.runIssue();
  assert.equal(claude.asked.length, 1);
  assert.equal(claude.calls.length, 0);
  assert.notEqual(status.state, "pr-open");
  assert.doesNotMatch(read(path.join(s.repos.worktrees, "mana-7", "node-bot", "util.js")), /\/\/ flash/);
  assert.ok(s.events.some((ev) => /didn't hand #7 to Claude Code/.test(ev.text)), s.events.map((ev) => ev.text).join("\n"));
});

test("a usage limit pauses: Claude's work stays, the run waits, and later it goes straight back to Claude", async () => {
  const partial = [[["coding__propose_edit", { path: "node-bot/util.js", old_text: "return a - b; // flash", new_text: "return a - b; // claude, halfway" }]], "Working on it... Claude usage limit reached.", { usageLimit: true }];
  // A new run has no plan yet, so it plans before its first edit, as Claude would when told to.
  const finishing = [[find, plan, ["coding__propose_edit", { path: "node-bot/util.js", old_text: "return a - b; // claude, halfway", new_text: "return a + b;" }], runTests, ...reviews, finish], "Done."];
  const claude = claudeSide({ claude: [partial, finishing] });
  const s = setup({ remote: { "deepseek-flash": flashTries }, escEnv: CLAUDE_ON, claude, testsPass: () => !/a - b/.test(read(path.join(s.repos.worktrees, "mana-7", "node-bot", "util.js"))) });
  let status = await s.runIssue();
  assert.equal(status.state, "waiting", status.step);
  assert.match(status.step, /usage limit/);
  assert.match(read(path.join(s.repos.worktrees, "mana-7", "node-bot", "util.js")), /claude, halfway/);
  assert.equal(s.e.held(7).why, "claude-limit");
  assert.deepEqual(s.e.tiersLeft(7).map((t) => t.id), ["claude"]);
  assert.equal(s.e.gate(7, s.e.tiers[1]).ok, false, "held until the window resets");
  s.setNow(new Date(OFF.getTime() + 6 * 3600 * 1000));
  status = await s.runIssue();
  assert.equal(claude.asked.length, 2, "asked again before it continues");
  assert.equal(claude.calls.length, 2);
  assert.match(claude.calls[1].before, /claude, halfway/);
  assert.equal(status.state, "pr-open", status.step);
});

test("Claude Code not set up: one line on how, and she isn't asked", async () => {
  const claude = claudeSide({ available: "Claude Code isn't signed in: run `claude`, then `/login` with your Claude account" });
  const s = setup({ remote: { "deepseek-flash": flashTries }, escEnv: CLAUDE_ON, claude, testsPass: () => false });
  await s.runIssue();
  assert.equal(claude.asked.length, 0);
  assert.equal(claude.calls.length, 0);
  assert.ok(s.events.some((ev) => /run `claude`, then `\/login`/.test(ev.text)), s.events.map((ev) => ev.text).join("\n"));
});

test("a held issue that fails again when it resumes ends as not done, not as a crash", async () => {
  const partial = [[["coding__propose_edit", { path: "node-bot/util.js", old_text: "return a - b; // flash", new_text: "return a - b; // claude, halfway" }]], "Claude usage limit reached.", { usageLimit: true }];
  const claude = claudeSide({ claude: [partial, gotNowhere] });
  const s = setup({ remote: { "deepseek-flash": flashTries }, escEnv: CLAUDE_ON, claude, testsPass: () => false });
  assert.equal((await s.runIssue()).state, "waiting");
  s.setNow(new Date(OFF.getTime() + 6 * 3600 * 1000));
  const status = await s.runIssue();
  assert.equal(claude.calls.length, 2);
  assert.notEqual(status.state, "failed", status.step);
  assert.doesNotMatch(status.step, /hit a problem/);
});
