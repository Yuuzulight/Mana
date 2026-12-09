const assert = require("node:assert/strict");
const { execFileSync, fork } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const test = require("node:test");
const { DRAFT_APPROVAL } = require("../self-work-drafts");

const branch = "mana/7-fix-the-add-helper";
const draftUrl = "https://github.com/x/y/pull/8";
const git = (cwd, ...args) => execFileSync("git", args, {
  cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
}).trim();

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mana-draft-restart-"));
  const origin = path.join(base, "origin.git");
  const live = path.join(base, "live");
  const worktree = path.join(base, "worktrees", "mana-7");
  const workers = [];
  t.after(async () => {
    for (const worker of workers) await worker.stop();
    fs.rmSync(base, { recursive: true, force: true });
  });
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, live);
  git(live, "config", "user.name", "Test");
  git(live, "config", "user.email", "test@example.com");
  fs.mkdirSync(path.join(live, "node-bot", "test"), { recursive: true });
  fs.writeFileSync(path.join(live, "node-bot", "util.js"), "function add(a, b) {\n  return a - b;\n}\n");
  git(live, "add", "-A");
  git(live, "commit", "-q", "-m", "init");
  git(live, "push", "-q", "origin", "main");

  const readJournal = (file) => {
    const journal = path.join(base, file);
    return fs.existsSync(journal) ? fs.readFileSync(journal, "utf8").trim().split("\n").map(JSON.parse) : [];
  };
  return {
    worktree,
    pushed: () => Boolean(git(origin, "for-each-ref", `refs/heads/${branch}`)),
    requests: () => readJournal("github-creates.jsonl"),
    lookups: () => readJournal("github-lookups.jsonl"),
    pushes: () => readJournal("git-pushes.jsonl"),
    revealEarlierDraft() {
      fs.copyFileSync(path.join(base, "github-delayed-draft.json"), path.join(base, "github-visible-draft.json"));
    },
    async boot(mode = "normal") {
      const child = fork(path.join(__dirname, "fixtures", "self-work-draft-process.js"), [base, mode], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
      const exited = once(child, "exit");
      const worker = {
        exited,
        async stop() {
          if (child.exitCode === null && child.signalCode === null) child.kill();
          await exited;
        },
      };
      workers.push(worker);
      const port = await Promise.race([
        once(child, "message").then(([message]) => message.port),
        exited.then(([code, signal]) => { throw new Error(`backend exited before listening: ${code ?? signal}`); }),
      ]);
      const root = `http://127.0.0.1:${port}`;
      const req = async (route, method = "GET", body) => {
        const result = await fetch(root + route, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
        return { status: result.status, ...(await result.json()) };
      };
      return Object.assign(worker, {
        req,
        decide: (id, decision = "allow-once") => req(`/approvals/${id}/decide`, "POST", { decision }),
        async waitFor(select) {
          for (let attempt = 0; attempt < 150; attempt++) {
            const value = await select(req);
            if (value) return value;
            await delay(60);
          }
          assert.fail(JSON.stringify(await req("/self-work")));
        },
        awaitApproval() {
          return this.waitFor(async () => (await req("/approvals/pending")).pending.find((pending) => pending.actionType === DRAFT_APPROVAL));
        },
      });
    },
  };
}

test("an actual backend process restart restores the same approval and only one draft is created", { timeout: 45_000 }, async (t) => {
  const fixture = setup(t);
  const first = await fixture.boot();
  assert.equal((await first.req("/self-work/start", "POST")).ok, true);
  const pending = await first.awaitApproval();
  assert.equal(pending.forceReview, true);
  assert.equal(pending.sessionId, "originating-chat");
  assert.equal(fixture.pushed(), false);
  assert.deepEqual(fixture.requests(), []);
  await first.stop();

  const second = await fixture.boot();
  const restored = await second.awaitApproval();
  assert.deepEqual(restored.details, pending.details);
  assert.equal(restored.id, pending.id);
  assert.equal(restored.sessionId, pending.sessionId);
  assert.equal(fixture.pushed(), false);
  assert.deepEqual(fixture.requests(), []);
  const decisions = await Promise.all([second.decide(restored.id), second.decide(restored.id)]);
  assert.equal(decisions.filter((decision) => decision.result?.ok).length, 1);
  assert.equal((await second.req("/self-work")).prUrl, draftUrl);
  assert.equal(fixture.pushed(), true);
  assert.equal(fixture.requests().length, 1);
  const [pr] = fixture.requests();
  assert.equal(pr.draft, true);
  assert.equal(pr.head.sha, restored.details.commit);
  await second.stop();

  const third = await fixture.boot();
  assert.equal((await third.req("/self-work")).prUrl, draftUrl);
  assert.deepEqual((await third.req("/approvals/pending")).pending, []);
  assert.equal((await third.decide(restored.id)).status, 404);
  assert.equal(fixture.requests().length, 1);
});

for (const mode of ["accepted", "unknown"]) {
  test(`a restart after an ${mode} create request reconciles without retrying`, { timeout: 45_000 }, async (t) => {
    const fixture = setup(t);
    const first = await fixture.boot(mode);
    assert.equal((await first.req("/self-work/start", "POST")).ok, true);
    const pending = await first.awaitApproval();
    const decision = first.decide(pending.id);
    await assert.rejects(decision);
    assert.equal((await first.exited)[0], 37);
    assert.equal(fixture.requests().length, 1);

    const second = await fixture.boot();
    const expected = mode === "accepted" ? "pr-open" : "needs-you";
    const recovered = await second.waitFor(async (req) => {
      const state = await req("/self-work");
      return state.state === expected && state;
    });
    if (mode === "accepted") {
      assert.equal(recovered.prUrl, draftUrl);
    } else {
      assert.match(recovered.step, /could not confirm/);
      assert.equal((await second.req("/self-work/start", "POST")).ok, false);
    }
    assert.deepEqual((await second.req("/approvals/pending")).pending, []);
    assert.equal(fixture.requests().length, 1);
  });
}

test("retrying an older unresolved issue rechecks GitHub without publishing again", { timeout: 60_000 }, async (t) => {
  const fixture = setup(t);
  const first = await fixture.boot("unknown");
  assert.equal((await first.req("/self-work/start", "POST")).ok, true);
  const pending = await first.awaitApproval();
  await assert.rejects(first.decide(pending.id));
  assert.equal((await first.exited)[0], 37);

  const second = await fixture.boot();
  await second.waitFor(async (req) => (await req("/self-work")).state === "needs-you");
  assert.equal((await second.req("/self-work/start", "POST", { issue: 8 })).ok, true);
  const newer = await second.awaitApproval();
  assert.equal((await second.decide(newer.id)).result.ok, true);
  assert.equal((await second.req("/self-work")).prUrl, "https://github.com/x/y/pull/9");
  await second.stop();

  const third = await fixture.boot();
  assert.equal((await third.req("/self-work")).issue, 8);
  const sends = fixture.requests().length;
  const pushes = fixture.pushes().length;
  assert.equal(sends, 2);
  assert.equal(pushes, 2);

  const previousLookups = fixture.lookups().length;
  const missing = await third.req("/self-work/start", "POST", { issue: 7 });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /could not confirm/);
  assert.deepEqual(fixture.lookups().slice(previousLookups), [{ head: branch, base: "main" }]);
  assert.equal((await third.req("/self-work")).state, "needs-you");
  assert.equal(fixture.requests().length, sends);

  fixture.revealEarlierDraft();
  const recovered = await third.req("/self-work/start", "POST", { issue: 7 });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.recoveredPr, draftUrl);
  assert.deepEqual(fixture.lookups().slice(previousLookups), [
    { head: branch, base: "main" }, { head: branch, base: "main" },
  ]);
  assert.equal((await third.req("/self-work")).prUrl, draftUrl);
  assert.deepEqual((await third.req("/approvals/pending")).pending, []);
  assert.equal(fixture.requests().length, sends);
  assert.equal(fixture.pushes().length, pushes);
});

for (const choice of ["deny", "stop"]) {
  test(`${choice} survives a restart and idle work leaves the issue alone`, { timeout: 45_000 }, async (t) => {
    const fixture = setup(t);
    const first = await fixture.boot();
    assert.equal((await first.req("/self-work/start", "POST")).ok, true);
    const pending = await first.awaitApproval();
    if (choice === "deny") {
      assert.equal((await first.decide(pending.id, "deny")).status, "denied");
    } else {
      assert.equal((await first.req("/self-work/stop", "POST")).stopped, true);
    }
    await first.stop();

    const second = await fixture.boot();
    assert.equal((await second.req("/self-work")).state, "stopped");
    assert.deepEqual((await second.req("/approvals/pending")).pending, []);
    assert.equal((await second.req("/self-work/idle", "POST")).ok, false);
    assert.equal(fixture.pushed(), false);
    assert.deepEqual(fixture.requests(), []);
  });
}

test("approval cannot publish a different checkout even after a restart", { timeout: 45_000 }, async (t) => {
  const fixture = setup(t);
  const first = await fixture.boot();
  assert.equal((await first.req("/self-work/start", "POST")).ok, true);
  const pending = await first.awaitApproval();
  await first.stop();
  fs.appendFileSync(path.join(fixture.worktree, "node-bot", "util.js"), "// changed after review\n");

  const second = await fixture.boot();
  assert.equal((await second.awaitApproval()).id, pending.id);
  const decision = await second.decide(pending.id);
  assert.equal(decision.result.ok, false);
  assert.match(decision.result.reason, /changed while the draft was waiting/);
  assert.equal((await second.req("/self-work")).state, "needs-you");
  assert.equal(fixture.pushed(), false);
  assert.deepEqual(fixture.requests(), []);
});
