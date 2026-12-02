// #1203: the self-work benchmark runner, on a throwaway repo with a fake
// model. Real git, real hidden test run.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { execFileSync } = require("node:child_process");

const { runCase, verifyCase, writeReport, summarize, failureKind, makeWorktree, removeWorktree } = require("../bench/self-work-bench");

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: "pipe" }).trim();
}

const bases = [];
test.after(() => bases.forEach((b) => fs.rmSync(b, { recursive: true, force: true })));

// A repo whose second commit fixes add() and adds the test for it, and a
// live node_modules folder the worktrees link to.
function makeRepo() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mana-bench-"));
  bases.push(base);
  const repo = path.join(base, "repo");
  fs.mkdirSync(path.join(repo, "node-bot", "test"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules\n");
  fs.writeFileSync(path.join(repo, "node-bot", "util.js"), "function add(a, b) {\n  return a - b;\n}\nmodule.exports = { add };\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  const baseSha = git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "node-bot", "util.js"), "function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n");
  fs.writeFileSync(
    path.join(repo, "node-bot", "test", "util.test.js"),
    'const test = require("node:test");\nconst assert = require("node:assert");\ntest("adds", () => assert.equal(require("../util").add(2, 3), 5));\n',
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "fix");
  const fixSha = git(repo, "rev-parse", "HEAD");
  fs.mkdirSync(path.join(repo, "node-bot", "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node-bot", "node_modules", "dep", "index.js"), "// live\n");
  const c = {
    id: "1-add-subtracts",
    issue: 1,
    title: "add() subtracts",
    body: "add(2, 3) gives -1.",
    base: baseSha,
    fix: fixSha,
    fixFiles: ["node-bot/util.js"],
    hiddenTests: ["node-bot/test/util.test.js"],
    testCommand: "node --test test/util.test.js",
    interface: "`add(a, b)` from node-bot/util.js.",
  };
  return { repo, worktrees: path.join(base, "worktrees"), c };
}

// A model that makes the given tool calls, in one round each.
function fakeModel(calls, tokens) {
  return async (prompt, policy, opts) => {
    assert.match(prompt, /add\(2, 3\) gives -1\.\n\nThe tests for this will use: `add\(a, b\)` from node-bot\/util\.js/);
    const toolCalls = [];
    for (const [name, args] of calls) {
      opts.onRound?.(toolCalls.length + 1, opts.maxRounds);
      await policy.executeTool(name, args);
      toolCalls.push({ name, args, ok: true });
      tokens.prompt += 100;
      tokens.completion += 10;
      tokens.peak = Math.max(tokens.peak, 100 * toolCalls.length);
    }
    return { content: "Fixed add().", toolCalls, rounds: toolCalls.length };
  };
}

const edit = (p, oldText, newText) => ["coding__propose_edit", { path: p, old_text: oldText, new_text: newText, summary: "fix" }];
const addTest = ["coding__propose_edit", { path: "node-bot/test/add.test.js", new_text: 'const test = require("node:test");\nconst assert = require("node:assert");\ntest("adds", () => assert.equal(require("../util").add(2, 3), 5));\n', summary: "cover the fix" }];
const finish = ["session_goal__finish", { reason: "fixed" }];
// #1213: and reviews her diff in three passes before she finishes.
const reviews = ["correctness", "edge cases", "scope"].map((pass) => ["self_work__review", { pass }]);
// #1211/#1212: she writes a short plan before her first edit; these cases test the runner, not test-first, so the plan says why.
// #1467: found first, then named in the plan.
const find = ["self_work__files", { contains: "util.js" }];
const plan = ["self_work__plan", { steps: ["fix add()", "finish"], files: ["node-bot/util.js: add() lives here"], no_test: "the bench case has its own hidden test" }];

function deps(r, calls) {
  const tokens = { prompt: 0, completion: 0, peak: 0, textCalls: 0 };
  // These fixtures exercise scoring on trusted synthetic code, not native approval/isolation.
  return { repoRoot: r.repo, worktreesDir: r.worktrees, runLoop: fakeModel(calls, tokens), runTests: require('../ai/coding-tool-source').runTestCommand, tokens, ramPercent: () => 50, onEvent: () => {}, sample: async () => ({ vramMb: 9000, ramPercent: 80 }) };
}

test('Windows benchmark refuses to run model work without its human test-approval gate', { skip: process.platform !== 'win32' }, async () => {
  const r = makeRepo();
  let called = false;
  const runner = require('../self-work').createSelfWork({ repoRoot: r.repo, runLoop: async () => { called = true; } });
  const result = await runner.bench({ number: 1, title: 'Fixture', body: '' }, r.repo);
  assert.match(result.error, /human approval gate/);
  assert.equal(called, false);
});

test("a bench worktree gets copies of the launcher's gitignored Folio feed and models, and removing it leaves the originals", () => {
  const { repo, worktrees, c } = makeRepo();
  const feed = path.join(repo, "windows-native-launcher", "folio-feed");
  fs.mkdirSync(feed, { recursive: true });
  fs.writeFileSync(path.join(feed, "Folio.1.0.0.nupkg"), "pkg");
  // And its fetched (gitignored) models, so its build doesn't download them.
  const models = path.join(repo, "windows-native-launcher", "assets", "speaker");
  fs.mkdirSync(models, { recursive: true });
  fs.writeFileSync(path.join(models, "voxceleb.onnx"), "model");
  const wt = path.join(worktrees, "feed");
  makeWorktree(repo, wt, c.base);
  assert.equal(fs.readFileSync(path.join(wt, "windows-native-launcher", "folio-feed", "Folio.1.0.0.nupkg"), "utf8"), "pkg");
  assert.equal(fs.readFileSync(path.join(wt, "windows-native-launcher", "assets", "speaker", "voxceleb.onnx"), "utf8"), "model");
  // Even where the base doesn't ignore them, the copies aren't changes of hers.
  assert.equal(git(wt, "status", "--porcelain", "--untracked-files=all"), "");
  removeWorktree(repo, wt);
  assert.equal(fs.existsSync(wt), false);
  assert.equal(fs.existsSync(path.join(feed, "Folio.1.0.0.nupkg")), true);
});

test("a case that fixes the bug passes its hidden test, and the worktree is gone after", async () => {
  const r = makeRepo();
  const result = await runCase(r.c, deps(r, [find, plan, edit("node-bot/util.js", "a - b", "a + b"), addTest, ["coding__run_tests", { path: "node-bot/test/add.test.js" }], ...reviews, finish]));

  assert.equal(result.passed, true, result.hiddenTail);
  assert.equal(result.ended, "finished");
  assert.equal(result.rounds, 9);
  assert.equal(result.toolCalls, 9);
  assert.equal(result.toolErrors, 0);
  assert.deepEqual([result.peakVramMb, result.peakRamPercent, result.failure], [9000, 80, null]);
  assert.deepEqual(result.tokens, { prompt: 900, completion: 90, peak: 900, textCalls: 0, tps: null });
  assert.deepEqual(result.diff, { files: ["node-bot/test/add.test.js", "node-bot/util.js"], added: 4, removed: 1 });
  assert.deepEqual(result.outside, []);
  assert.match(result.patch, /\+  return a \+ b;/);
  // Cleaned up: the worktree, and only the link to the live packages.
  assert.equal(fs.existsSync(path.join(r.worktrees, "bench-1-add-subtracts")), false);
  assert.doesNotMatch(git(r.repo, "worktree", "list"), /bench-1-add/);
  assert.equal(fs.readFileSync(path.join(r.repo, "node-bot", "node_modules", "dep", "index.js"), "utf8"), "// live\n");
  // Nothing landed on the repo's own branch.
  assert.equal(git(r.repo, "rev-parse", "HEAD"), r.c.fix);
});

// #1406/#1411: --remote runs her loop on a DeepSeek model, with the key from Settings.
test("--remote needs the DeepSeek key from Settings and names the model, thinking and reviewer", () => {
  const { remoteModel } = require("../bench/self-work-bench");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mana-bench-remote-"));
  const tokens = { prompt: 0, completion: 0, peak: 0, textCalls: 0 };
  assert.throws(() => remoteModel(root, tokens, {}, { model: "deepseek-flash", thinking: true }), /no DeepSeek key/);
  fs.mkdirSync(path.join(root, "node-bot", "data"), { recursive: true });
  fs.writeFileSync(path.join(root, "node-bot", "data", "model-settings.json"), JSON.stringify({ escalation: { enabled: true, apiKey: "sk-test" } }));
  const m = remoteModel(root, tokens, {}, { model: "deepseek-flash", thinking: false });
  assert.ok(m.model.startsWith("deepseek-flash (thinking off; reviewer: "), m.model);
  assert.equal(typeof m.runLoop, "function");
});

test("a wrong fix fails the hidden test, and files outside the real fix are named", async () => {
  const r = makeRepo();
  const result = await runCase(
    r.c,
    deps(r, [find, plan, edit("node-bot/util.js", "a - b", "a * b"), ["self_work__plan", { files: ["node-bot/extra.js: a helper the fix uses"] }], edit("node-bot/extra.js", "", "module.exports = 1;\n")]),
  );

  assert.equal(result.passed, false);
  assert.equal(result.ended, "not-finished");
  assert.deepEqual(result.outside, ["node-bot/extra.js"]);
  assert.match(result.hiddenTail, /fail/i);
  assert.equal(fs.existsSync(path.join(r.worktrees, "bench-1-add-subtracts")), false);
});

test("a model reply that breaks the loop is recorded as an error, and the bench goes on", async () => {
  const r = makeRepo();
  const d = deps(r, []);
  d.runLoop = async (prompt, policy, opts) => {
    opts.onRound(1, opts.maxRounds);
    await policy.executeTool("self_work__read", { path: "node-bot/util.js" });
    await assert.rejects(policy.executeTool("self_work__read", { path: "node-bot/missing.js" }));
    throw new Error("llama-server reply failed (500): Failed to parse tool call arguments as JSON");
  };
  const result = await runCase(r.c, d);

  assert.equal(result.ended, "error");
  assert.deepEqual([result.rounds, result.toolCalls, result.toolErrors], [1, 2, 1]);
  assert.match(result.error, /Failed to parse tool call/);
  assert.equal(result.passed, false);
  assert.equal(fs.existsSync(path.join(r.worktrees, "bench-1-add-subtracts")), false);
});

test("verify: the hidden test fails at the base and passes with the fix's files", () => {
  const r = makeRepo();
  const v = verifyCase(r.c, { repoRoot: r.repo, worktreesDir: r.worktrees });
  assert.deepEqual(v, { id: r.c.id, ok: true, failsAtBase: true, passesWithFix: true, tail: "" });
});

test("the report has a row per case and each case's diff", async () => {
  const r = makeRepo();
  const out = path.join(r.repo, "..", "report");
  const result = await runCase(r.c, deps(r, [find, plan, edit("node-bot/util.js", "a - b", "a + b"), addTest, ["coding__run_tests", { path: "node-bot/test/add.test.js" }], ...reviews, finish]));
  const md = writeReport([result], out, { model: "fake.gguf" });

  assert.match(md, /Model: fake\.gguf\. 1 cases x 1 repeat\(s\)\./);
  assert.match(md, /\*\*pass@1 100%, pass@1 100%\*\*/);
  assert.match(md, /\| 1-add-subtracts \| - \| 1 \| pass \| finished \| - \| 9 \| 9 \(0\) \| \d+s \| 900 \/ 90 \/ 900 \| 0 \|/);
  const json = JSON.parse(fs.readFileSync(path.join(out, "report.json"), "utf8"));
  assert.equal(json.results[0].patch, undefined);
  assert.match(fs.readFileSync(path.join(out, "1-add-subtracts.diff"), "utf8"), /a \+ b/);
  // #1467: every tool call she made, in order, beside the diff; not in report.json.
  assert.equal(json.results[0].trace, undefined);
  const trace = fs.readFileSync(path.join(out, "1-add-subtracts.trace.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(trace.length, 9);
  assert.deepEqual(trace.map((t) => t.n), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.ok(trace.some((t) => t.name === "coding__propose_edit" && /a \+ b/.test(t.args)));
});

// #1221
test("a live case's hidden tests come from its own folder, and verify only needs them to fail at the base", () => {
  const r = makeRepo();
  const hiddenFrom = path.join(r.repo, "..", "hidden");
  fs.mkdirSync(path.join(hiddenFrom, "node-bot", "test"), { recursive: true });
  fs.writeFileSync(
    path.join(hiddenFrom, "node-bot", "test", "util.test.js"),
    'const test = require("node:test");\nconst assert = require("node:assert");\ntest("adds", () => assert.equal(require("../util").add(1, 1), 2));\n',
  );
  const live = { ...r.c, id: "2-live", fix: null, hiddenFrom };
  assert.deepEqual(verifyCase(live, { repoRoot: r.repo, worktreesDir: r.worktrees }).ok, true);
});

test("a fixed case with its own hidden folder uses those tests, not the fix's", () => {
  const r = makeRepo();
  const hiddenFrom = path.join(r.repo, "..", "hidden");
  fs.mkdirSync(path.join(hiddenFrom, "node-bot", "test"), { recursive: true });
  // Fails even with the fix, so only these tests can make verify fail.
  fs.writeFileSync(
    path.join(hiddenFrom, "node-bot", "test", "util.test.js"),
    'const test = require("node:test");\nconst assert = require("node:assert");\ntest("adds", () => assert.equal(require("../util").add(1, 1), 3));\n',
  );
  const v = verifyCase({ ...r.c, id: "3-fixed-hidden", hiddenFrom }, { repoRoot: r.repo, worktreesDir: r.worktrees });
  assert.equal(v.failsAtBase, true);
  assert.equal(v.passesWithFix, false);
});

test("pass@1 is the mean over repeats, pass@k any repeat, the spread the fewest and most passes", () => {
  const run = (id, kind, repeat, passed) => ({ id, kind, repeat, passed, wallMs: 1000, rounds: 5, toolCalls: 5, tokens: { prompt: 10, completion: 1, peak: 10 } });
  const s = summarize([
    run("a", "node-bug", 1, true), run("b", "launcher", 1, false),
    run("a", "node-bug", 2, false), run("b", "launcher", 2, false),
    run("a", "node-bug", 3, true), run("b", "launcher", 3, true),
  ]);
  assert.equal(s.overall.pass1, 0.5);
  assert.equal(s.overall.passK, 1);
  assert.deepEqual(s.overall.spread, [0, 2]);
  assert.equal(s.byKind["node-bug"].pass1, 2 / 3);
  assert.equal(s.byKind.launcher.passK, 1);
});

test("each failed run gets one failure kind", () => {
  const c = { fixFiles: ["node-bot/util.js", "docs/x.md"] };
  const base = { passed: false, ended: "not-finished", summary: "", rounds: 5, maxRounds: 20, editErrors: 0, contextSize: 16384, outside: [], tokens: { peak: 5000, textCalls: 0 }, diff: { files: [] } };
  const kind = (over) => failureKind({ ...base, ...over }, c);
  assert.equal(kind({ passed: true }), null);
  // #1467: the harness failing her comes first; it isn't the model's failure.
  assert.equal(kind({ harnessErrors: ["coding__run_tests: Copy would leave the approved source: x"], rounds: 20 }), "harness error");
  assert.equal(kind({ tokens: { peak: 13000, textCalls: 0 } }), "context overflow");
  assert.equal(kind({ ended: "stuck" }), "stuck");
  assert.equal(kind({ ended: "refuted" }), "no valid edit: reviewer refusal");
  assert.equal(kind({ ended: "error", error: "llama-server reply failed (500): Failed to parse tool call arguments" }), "no valid edit: parse failure");
  assert.equal(kind({ editErrors: 2 }), "no valid edit: bad arguments");
  assert.equal(kind({ tokens: { peak: 5000, textCalls: 1 } }), "no valid edit: parse failure");
  assert.equal(kind({ rounds: 20 }), "out of rounds");
  assert.equal(kind({ rounds: 20, tokens: { peak: 5000, textCalls: 1 } }), "out of rounds", "a call in the forced final answer");
  assert.equal(kind({}), "no valid edit");
  assert.equal(kind({ diff: { files: ["node-bot/other.js"] }, outside: ["node-bot/other.js"] }), "wrong file");
  assert.equal(kind({ diff: { files: ["node-bot/util.js", "node-bot/x.js"] }, outside: ["node-bot/x.js"] }), "scope creep");
  assert.equal(kind({ diff: { files: ["node-bot/util.js"] } }), "tests fail");
});

// #1249: a case's id and hidden tests stay inside the repo.
test("case files with an id or hidden test that climbs out or is absolute are refused", () => {
  const { loadCases } = require("../bench/self-work-bench");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mana-bench-cases-"));
  bases.push(dir);
  const write = (c) => {
    for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
    fs.writeFileSync(path.join(dir, "case.json"), JSON.stringify({ id: "1-ok", hiddenTests: ["node-bot/test/util.test.js"], ...c }));
  };
  write({});
  assert.equal(loadCases(dir)[0].id, "1-ok");
  for (const bad of [{ id: "../evil" }, { id: "a/b" }, { id: "x..y" }]) {
    write(bad);
    assert.throws(() => loadCases(dir), /bad case id/);
  }
  for (const hidden of ["../outside.test.js", "node-bot/../../x.js", "/etc/passwd", "C:\\Windows\\x.js", "node-bot\\..\\..\\x.js"]) {
    write({ hiddenTests: [hidden] });
    assert.throws(() => loadCases(dir), /must be a relative path inside the repo/, hidden);
  }
});

// #1231: a generated case is a bug patched into the base, with the test that
// catches it out of the tree until she's done.
function generatedCase(r) {
  const file = path.join(r.repo, "node-bot", "util.js");
  const good = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, good.replace("a + b", "a - b"));
  const mutation = `${git(r.repo, "diff", "--", "node-bot/util.js")}\n`;
  git(r.repo, "checkout", "--", "node-bot/util.js");
  return { ...r.c, id: "gen-add", base: r.c.fix, mutation };
}

test("a generated case: the bug is patched in, its test hidden, and her diff is only her fix", async () => {
  const r = makeRepo();
  const c = generatedCase(r);
  const d = deps(r, []);
  const fixIt = fakeModel([find, plan, edit("node-bot/util.js", "a - b", "a + b"), ...reviews, finish], d.tokens);
  d.runLoop = async (prompt, policy, opts) => {
    await assert.rejects(policy.executeTool("self_work__read", { path: "node-bot/test/util.test.js" }));
    return fixIt(prompt, policy, opts);
  };
  const result = await runCase(c, d);

  assert.equal(result.passed, true, result.hiddenTail);
  assert.deepEqual(result.diff, { files: ["node-bot/util.js"], added: 1, removed: 1 });
  assert.match(result.patch, /-  return a - b;\n\+  return a \+ b;/);
  assert.deepEqual(verifyCase(c, { repoRoot: r.repo, worktreesDir: r.worktrees }), { id: c.id, ok: true, failsAtBase: true, passesWithFix: true, tail: "" });
});

test("a generated case's bug is committed: a reset to HEAD keeps it, and its test stays hidden", async () => {
  const r = makeRepo();
  const c = generatedCase(r);
  const wt = path.join(r.worktrees, `bench-${c.id}`);
  const d = deps(r, []);
  d.runLoop = async () => {
    git(wt, "reset", "-q", "--hard", "HEAD");
    git(wt, "clean", "-fdq", "-e", "node_modules");
    assert.match(fs.readFileSync(path.join(wt, "node-bot", "util.js"), "utf8"), /a - b/);
    assert.equal(fs.existsSync(path.join(wt, "node-bot", "test", "util.test.js")), false);
    return { content: "Not done yet." };
  };
  const result = await runCase(c, d);
  assert.deepEqual(result.diff.files, []);
  assert.equal(result.passed, false);
});

test("a mutation that doesn't apply leaves no worktree behind", async () => {
  const r = makeRepo();
  const c = { ...generatedCase(r), mutation: "not a patch\n" };
  await assert.rejects(runCase(c, deps(r, [])));
  assert.equal(fs.existsSync(path.join(r.worktrees, `bench-${c.id}`)), false);
  assert.doesNotMatch(git(r.repo, "worktree", "list"), /bench-gen-add/);
});

test("#1278: a pause unloads the bench's model, and it's loaded again once the game ends", async () => {
  const { waitOut } = require("../bench/self-work-bench");
  const calls = [];
  const model = { stop: async () => calls.push("stop"), start: async () => calls.push("start") };
  const c = { id: "1-add-subtracts" };
  const gate = (gaming) => ({ isGaming: () => gaming.shift() ?? false, ramPercent: () => 50, backendModelUp: async () => false });
  const sleep = async () => calls.push("sleep");

  assert.equal(await waitOut(c, gate([false]), model, sleep), null);
  assert.deepEqual(calls, [], "no pause: the model stays loaded");

  assert.equal(await waitOut(c, gate([true, true, false]), model, sleep), null);
  assert.deepEqual(calls, ["stop", "sleep", "sleep", "start"]);

  // #1467: a game longer than 20 minutes is still waited out.
  calls.length = 0;
  assert.equal(await waitOut(c, gate(Array(30).fill(true)), model, sleep), null);
  assert.deepEqual(calls, ["stop", ...Array(30).fill("sleep"), "start"]);

  // High RAM that never clears still stops the run after 20.
  calls.length = 0;
  const why = await waitOut(c, { isGaming: () => false, ramPercent: () => 99, backendModelUp: async () => false }, model, sleep);
  assert.match(why, /RAM is at 99%/);
  assert.deepEqual(calls, ["stop", ...Array(20).fill("sleep")], "never cleared: stays unloaded, the run stops");
});

test("a llama-server killed while loading stops the wait at once", async () => {
  const { waitUp } = require("../bench/self-work-bench");
  const { EventEmitter } = require("node:events");
  const server = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  let sleeps = 0;
  const sleep = async () => {
    sleeps += 1;
    Object.assign(server, { signalCode: "SIGTERM" }); // the RAM watchdog's kill
  };
  await assert.rejects(waitUp(server, async () => false, sleep), /exited \(SIGTERM\)/);
  assert.equal(sleeps, 1);
});

// #1452: the bench approves its own sandboxed test runs in its own worktrees, and nothing else.
test("the bench pre-approves only sandboxed tests in its own worktrees", async () => {
  const { benchTestGate } = require("../bench/self-work-bench");
  const { approveSelfWorkTests } = require("../tools/self-work-test-approval");
  const root = path.join(os.tmpdir(), "Mana-worktrees");
  const gate = benchTestGate(root);
  const ask = (cwd, unrestricted = false) =>
    approveSelfWorkTests({ gate, command: "npm test", cwd, unrestricted, cancelled: () => false, run: async () => "ran" });

  assert.equal(await ask(path.join(root, "bench-1-add-subtracts", "node-bot")), "ran");
  await assert.rejects(ask(path.join(root, "bench-1-add-subtracts"), true), /never approves an unrestricted/);
  await assert.rejects(ask(path.join(root, "settings-general")), /outside the bench's own worktrees/);
  await assert.rejects(ask(path.join(root, "bench-1-add-subtracts", "..", "..", "Users")), /outside the bench's own worktrees/);
  assert.equal((await gate.requestApproval("memory-write", { payload: {} })).status, "blocked");
});

test("caseEstimateMs: the rounds a run needs at 45 s each, up to the next 5 minutes", () => {
  const { caseEstimateMs } = require("../bench/self-work-bench");
  assert.equal(caseEstimateMs({ minRounds: 9 }), 25 * 60 * 1000);
  assert.equal(caseEstimateMs({ minRounds: 36 }), 45 * 60 * 1000);
  assert.equal(caseEstimateMs({}), 15 * 60 * 1000);
});

test("addSpend keeps flat totals and a per-model split that agree", () => {
  const { addSpend } = require("../bench/self-work-bench");
  const spend = {};
  addSpend(spend, "deepseek-flash", { cacheHit: 100, cacheMiss: 10, output: 5, reasoning: 2 }, 0.01);
  addSpend(spend, "deepseek-flash", { cacheHit: 50, cacheMiss: 0, output: 5, reasoning: 0 }, 0.02);
  addSpend(spend, "deepseek-v4-pro", { cacheHit: 1, cacheMiss: 2, output: 3, reasoning: 4 }, 0.5);
  assert.equal(spend.byModel["deepseek-flash"].usd, 0.03);
  assert.equal(spend.byModel["deepseek-flash"].cacheHit, 150);
  assert.equal(spend.byModel["deepseek-v4-pro"].output, 3);
  assert.equal(spend.usd, 0.53);
  assert.equal(spend.output, 13);
});

test("worktreePrefix gives each setup its own bench- folder prefix", () => {
  const { worktreePrefix } = require("../bench/self-work-bench");
  assert.equal(worktreePrefix("flash"), "bench-flash-");
  assert.equal(worktreePrefix(undefined), "bench-");
  assert.equal(worktreePrefix("a b/../c"), "bench-a-b-c-");
});

test("cost per solved case overall, by kind and by model; nothing solved gives null, not Infinity", () => {
  const run = (id, kind, passed, costUsd, costByModel, ended = "finished") => ({ id, kind, repeat: 1, passed, ended, costUsd, costByModel, wallMs: 1000, rounds: 5, toolCalls: 5, tokens: { prompt: 10, completion: 1, peak: 10 } });
  const s = summarize([
    run("a", "node-bug", true, 1, { "deepseek-v4-pro": 1 }),
    run("b", "node-bug", true, 2, { "deepseek-v4-pro": 1.5, "deepseek-flash": 0.5 }),
    run("c", "launcher", false, 3, { "deepseek-v4-pro": 3 }, "stuck"),
  ]);
  assert.equal(s.money.usd, 6);
  assert.equal(s.money.usdPerSolved, 3);
  assert.equal(s.byKind["node-bug"].usdPerSolved, 1.5);
  assert.equal(s.byKind.launcher.usdPerSolved, null);
  assert.deepEqual(s.byModelUsd, { "deepseek-v4-pro": 5.5, "deepseek-flash": 0.5 });
  assert.deepEqual(s.endedBy, { finished: 2, stuck: 1 });
  assert.equal(summarize([run("c", "launcher", false, 3, {})]).money.usdPerSolved, null);
});

test("spendDelta is what one case added to the run's spend, in total and per model", () => {
  const { spendDelta, addSpend } = require("../bench/self-work-bench");
  const spend = {};
  addSpend(spend, "deepseek-flash", { cacheHit: 1 }, 0.25);
  const before = JSON.parse(JSON.stringify(spend));
  addSpend(spend, "deepseek-v4-pro", { cacheHit: 1 }, 0.5);
  addSpend(spend, "deepseek-flash", { cacheHit: 1 }, 0.25);
  assert.deepEqual(spendDelta(before, spend), { costUsd: 0.75, costByModel: { "deepseek-v4-pro": 0.5, "deepseek-flash": 0.25 } });
  assert.deepEqual(spendDelta({}, {}), { costUsd: 0, costByModel: {} });
});

test("the report prints cost per solved case, by model and by kind", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-cost-report-"));
  const run = (id, kind, passed, costUsd) => ({ id, kind, repeat: 1, passed, ended: "finished", costUsd, costByModel: { "deepseek-flash": costUsd }, wallMs: 1000, rounds: 5, toolCalls: 5, toolErrors: 0, tokens: { prompt: 10, completion: 1, peak: 10 }, diff: { added: 1, removed: 0, files: ["a.js"] }, outside: [] });
  const md = writeReport([run("a", "node-bug", true, 0.5), run("b", "node-bug", false, 0.5)], dir, { label: "x" });
  assert.match(md, /Cost: \$1\.00 in all, \$1\.00 per solved case \(1 solved\)/);
  assert.match(md, /deepseek-flash \$1\.00/);
  assert.match(md, /\| node-bug \| 2 \| 50% \| 50% \| 1-1 \| \$1\.00 \| \$1\.00 \|/);
});

// #1406: --setup flash-claude: Flash first; a case it fails goes to Claude Code in the same worktree.
function claudeDeps(r, flashCalls, claudeCalls, extra = {}) {
  const { benchTestGate } = require("../bench/self-work-bench");
  const seen = [];
  const base = deps(r, flashCalls);
  return {
    seen,
    deps: {
      ...base,
      claude: true,
      approvalGate: benchTestGate(r.worktrees, { claude: true }),
      claudeRunner: (worktree) => async (prompt, policy) => {
        seen.push({ worktree, prompt, before: fs.readFileSync(path.join(worktree, "node-bot", "util.js"), "utf8") });
        for (const [name, args] of claudeCalls) {
          try {
            await policy.executeTool(name, args);
          } catch {}
        }
        return { content: extra.usageLimit ? "Claude usage limit reached." : "I fixed it.", rounds: claudeCalls.length, messages: null, usage: { totalTokens: 500 }, ...extra };
      },
    },
  };
}

test("flash-claude: a case Flash fails goes to Claude in the same worktree, and its fix passes the hidden test", async () => {
  const r = makeRepo();
  const flash = [find, plan, edit("node-bot/util.js", "a - b", "a - b /* flash */"), ...reviews, finish];
  const { deps: d, seen } = claudeDeps(r, flash, [edit("node-bot/util.js", "a - b /* flash */", "a + b"), ...reviews, finish]);
  const result = await runCase(r.c, d);
  assert.equal(seen.length, 1);
  assert.match(seen[0].before, /a - b \/\* flash \*\//, "Claude starts from Flash's worktree");
  assert.match(seen[0].prompt, /change is in your worktree/);
  assert.equal(result.passed, true, result.hiddenTail);
  assert.deepEqual(result.claude, { ran: true, rounds: 5, tokens: 500, usageLimit: false });
});

test("flash-claude: a case Flash passes never reaches Claude", async () => {
  const r = makeRepo();
  // Flash fixes it and passes a test of its own (the case's hidden test only arrives after the run).
  const ownTest = ["coding__propose_edit", { path: "node-bot/test/own.test.js", new_text: ['const test = require("node:test");', 'const assert = require("node:assert");', 'test("adds", () => assert.equal(require("../util").add(2, 3), 5));', ""].join("\n"), summary: "a test" }];
  const { deps: d, seen } = claudeDeps(r, [find, plan, ownTest, edit("node-bot/util.js", "a - b", "a + b"), ["coding__run_tests", { path: "node-bot/test/own.test.js" }], ...reviews, finish], []);
  const result = await runCase(r.c, d);
  assert.equal(result.passed, true, result.hiddenTail);
  assert.equal(seen.length, 0);
  assert.equal(result.claude, undefined);
});

test("the bench gate approves a Claude handoff only under flash-claude", async () => {
  const { benchTestGate } = require("../bench/self-work-bench");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mana-bench-gate-"));
  const plain = benchTestGate(root);
  plain.registerExecutor("self-work-claude", async () => "ok");
  assert.equal((await plain.requestApproval("self-work-claude", { payload: {} })).status, "blocked");
  const withClaude = benchTestGate(root, { claude: true });
  withClaude.registerExecutor("self-work-claude", async () => "ok");
  assert.equal((await withClaude.requestApproval("self-work-claude", { payload: {} })).status, "approved");
});

test("a Claude usage limit is marked on the case, and the bench says how to resume", async () => {
  const r = makeRepo();
  const flash = [find, plan, edit("node-bot/util.js", "a - b", "a - b /* flash */"), ...reviews, finish];
  const { deps: d } = claudeDeps(r, flash, [], { usageLimit: true });
  const result = await runCase(r.c, d);
  assert.equal(result.claude.usageLimit, true);
  const { claudeLimitStop } = require("../bench/self-work-bench");
  assert.equal(claudeLimitStop("1-add", ["2-b", "3-c"]), "Stopping after 1-add: Claude's usage limit is reached. Resume after it resets with: --case 2-b --case 3-c");
});

test("the report counts Claude's part on its own, in tokens, with no dollar figure", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "mana-bench-report-"));
  const row = (id, passed, claude) => ({ id, kind: "node-bug", repeat: 1, passed, ended: "finished", costUsd: 0.05, costByModel: { "deepseek-flash": 0.05 }, wallMs: 1000, rounds: 5, toolCalls: 5, tokens: { prompt: 10, completion: 1, peak: 10 }, toolErrors: 0, diff: { files: [], added: 0, removed: 0 }, outside: [], ...(claude ? { claude } : {}) });
  const md = writeReport([row("a", true, { ran: true, rounds: 5, tokens: 500, usageLimit: false }), row("b", false, { ran: true, rounds: 3, tokens: 200, usageLimit: false }), row("c", true)], out, {});
  assert.match(md, /Claude Code: 2 handoffs, 1 passed, 700 tokens on the subscription/);
});
