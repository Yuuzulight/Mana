"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { plan, selected } = require("./specializer-trials");
const { benchTestGate } = require("./self-work-bench");
const { createSelfWork } = require("../self-work");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

async function judge({ mode, index, raw, nonce }) {
  assert.equal(process.platform, "win32");
  assert(/^[a-f0-9]{48}$/.test(nonce));
  const task = plan(mode)[index];
  const decision = selected(raw, task);
  if (decision.error) return { passed: false, error: decision.error };
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "mana-trial-"));
  const repo = path.join(root, "bench-agent");
  const target = "node-bot/value.js";
  const file = path.join(repo, target);
  const git = (...args) => execFileSync("git", args, { cwd: repo, windowsHide: true, stdio: "pipe" });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, task.initial);
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=Trial", "-c", "user.email=test@localhost", "-c", "commit.gpgSign=false", "commit", "-qm", "base");
    const actions = [];
    const policyRun = createSelfWork({ repoRoot: repo, worktreesDir: root, approvalGate: benchTestGate(root),
      onEvent() {}, async runLoop(_, policy, opts) {
        for (const code of decision.commands) {
          const [name, args] = code === "F" ? ["self_work__files", { contains: "value.js" }]
            : code === "R" ? ["self_work__read", { path: target, start_line: 1, end_line: 1 }]
            : code === "P" ? ["self_work__plan", { steps: ["Replace expression", "Verify"], files: [target + ": faulty expression"], no_test: "Independent checks follow" }]
            : ["coding__propose_edit", { path: target, new_text: decision.edit, summary: "Replace expression" }];
          opts.onRound?.(actions.length + 1, 4);
          const result = await policy.executeTool(name, args);
          let data;
          try { data = JSON.parse(result); } catch { /* text inspection */ }
          assert(!data?.error && (!data?.status || data.status === "ok"));
          if (name === "coding__propose_edit") assert(data?.status === "ok" && data.relativePath === target && data.diff);
          actions.push(name);
        }
        return { content: "Finished trial", rounds: actions.length };
      } });
    const result = await policyRun.bench({ number: 941, title: "Repair expression", body: task.family }, repo);
    assert(!result.error && !result.run.halt && actions.length === decision.commands.length, "POLICY_FAILURE");
    assert.equal(fs.readFileSync(file, "utf8"), decision.edit);
    const cwd = path.join(root, "bench-final");
    fs.mkdirSync(cwd);
    fs.copyFileSync(file, path.join(cwd, "value.js"));
    fs.writeFileSync(path.join(cwd, "trial.json"), JSON.stringify({ family: task.family, nonce }));
    fs.writeFileSync(path.join(cwd, "oracle.cjs"), fs.readFileSync(path.join(__dirname, "specializer-hidden.cjs")), { flag: "wx" });
    const gate = benchTestGate(root);
    const type = "self-work-sandbox-tests";
    gate.registerExecutor(type, () => require("../tools/native-execution").runSandboxedTestCommand("node oracle.cjs", cwd));
    const receipt = await gate.requestApproval(type, { payload: { cwd, unrestricted: false } });
    const { exitCode, timedOut, output } = receipt.result;
    const passed = exitCode === 0;
    assert(receipt.status === "approved" && [0, 1].includes(exitCode) && timedOut === false);
    assert.equal(output.trim(), JSON.stringify({ nonce, digest: digest(decision.edit), passed }));
    assert.equal(fs.readFileSync(file, "utf8"), decision.edit);
    return { actions, sandbox: "AppContainer", exitCode, output, passed };
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}
if (require.main === module) {
  judge(JSON.parse(fs.readFileSync(0, "utf8"))).then(row => process.stdout.write(JSON.stringify(row)))
    .catch(() => { console.error("JUDGE_FAILURE"); process.exitCode = 1; });
}
module.exports = { judge };
