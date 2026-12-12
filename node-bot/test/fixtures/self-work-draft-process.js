// Test-only backend process. Git operations use the temporary bare origin.
// Only the GitHub transport is faked, with responses persisted across kills.
const express = require("express");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createSelfWork } = require("../../self-work");
const { createApprovalGate } = require("../../approval-gate");
const { runCommand } = require("../../ai/git-tool-source");
const { registerApprovalGateRoutes } = require("../../capabilities/approval-gate-capability");
const { fakeGitOrigin, useLocalOrigin, isDraftCreate, fakePull } = require("./self-work-drafts");

const [base, mode] = process.argv.slice(2);
const journal = path.join(base, "github-creates.jsonl");
const delayedDraft = path.join(base, "github-delayed-draft.json");
const visibleDraft = path.join(base, "github-visible-draft.json");
const lookups = path.join(base, "github-lookups.jsonl");
const pushes = path.join(base, "git-pushes.jsonl");
const approvalGate = createApprovalGate({ dataDir: path.join(base, "approvals") });
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
const ok = (data) => ({ code: 0, stdout: JSON.stringify(data), stderr: "" });

async function exec(cmd, args, options) {
  const fakeOrigin = fakeGitOrigin(cmd, args);
  if (fakeOrigin) return fakeOrigin;
  if (cmd === "git") {
    if (args[0] === "push") fs.appendFileSync(pushes, JSON.stringify(args) + "\n");
    return runCommand(cmd, useLocalOrigin(cmd, args, options.cwd, git), options);
  }
  if (cmd !== "gh") throw new Error(`unexpected command: ${cmd}`);
  if (isDraftCreate(args)) {
    const pr = fakePull(options.cwd, args, git);
    if (pr.head.ref.startsWith("mana/8-")) pr.html_url = "https://github.com/x/y/pull/9";
    if (mode === "unknown") fs.writeFileSync(delayedDraft, JSON.stringify(pr));
    fs.appendFileSync(journal, JSON.stringify(mode === "unknown" ? null : pr) + "\n");
    if (mode !== "normal") process.exit(37);
    return ok(pr);
  }
  if (args.includes("repos/x/y/pulls")) {
    const prs = fs.existsSync(journal) ? fs.readFileSync(journal, "utf8").trim().split("\n").map(JSON.parse).filter(Boolean) : [];
    if (fs.existsSync(visibleDraft)) prs.push(JSON.parse(fs.readFileSync(visibleDraft, "utf8")));
    const head = args.find(arg => arg.startsWith("head="))?.slice("head=x:".length);
    const target = args.find(arg => arg.startsWith("base="))?.slice("base=".length);
    fs.appendFileSync(lookups, JSON.stringify({ head, base: target }) + "\n");
    return ok(prs.filter(pr => pr.head.ref === head && pr.base.ref === target));
  }
  if (args[0] === "issue" && args[1] === "view") {
    return ok({ number: Number(args[2]), title: "Fix the add helper", body: "add() subtracts.", state: "OPEN", labels: [{ name: "mana-task" }] });
  }
  if (args[0] === "issue" && args[1] === "list") return ok([{ number: 7 }]);
  if (args[0] === "pr" && args[1] === "list") return ok([]);
  if (args[0] === "api" && args[1] === "user") return { code: 0, stdout: "owner", stderr: "" };
  throw new Error(`unexpected gh arguments: ${args.join(" ")}`);
}

const selfWork = createSelfWork({
  repoRoot: path.join(base, "live"),
  worktreesDir: path.join(base, "worktrees"),
  publicationDbPath: path.join(base, "drafts.db"),
  approvalGate,
  exec,
  env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MANA_SELF_WORK_ATTEMPTS: "1" },
  reviewEdit: async () => null,
  async runLoop(_prompt, policy, options) {
    options.onRound?.(1, options.maxRounds);
    const call = (name, args) => policy.executeTool(name, args);
    await call("self_work__files", { contains: "util.js" });
    await call("self_work__plan", { steps: ["Fix add", "Verify"], files: ["node-bot/util.js: add implementation"], no_test: "scripted fixture" });
    await call("coding__propose_edit", { path: "node-bot/util.js", old_text: "return a - b;", new_text: "return a + b;" });
    await call("coding__run_tests", { path: "node-bot/test/util.test.js" });
    for (const pass of ["correctness", "edge cases", "scope"]) await call("self_work__review", { pass });
    await call("session_goal__finish", { reason: "fixed" });
    return { content: "Fixed and verified the addition helper." };
  },
  runTests: async () => ({ exitCode: 0, timedOut: false, output: "ok" }),
  onEvent: () => {},
  ramPercent: () => 20,
});

const app = express();
app.use(express.json());
registerApprovalGateRoutes(app, { approvalGate, checkAdminAuth: () => true });
app.get("/self-work", (_req, res) => res.json(selfWork.status()));
app.post("/self-work/start", async (req, res) => res.json(await selfWork.start(req.body?.issue ?? 7, { sessionId: "originating-chat" })));
app.post("/self-work/stop", (_req, res) => res.json({ stopped: selfWork.stop() }));
app.post("/self-work/idle", async (_req, res) => res.json(await selfWork.startIdle()));
const server = app.listen(0, "127.0.0.1", () => process.send({ port: server.address().port }));
