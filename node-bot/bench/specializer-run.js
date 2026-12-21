"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const bench = require("./self-work-bench");
const { hash, promptFor, budget, variants, tasks, validateInputs, verify, baseline } = require("./specializer-policy");

async function localAnswer(model, prompt) {
  validateInputs([], model);
  assert.equal(model.name, "model.gguf");
  assert.equal(model.port, 57670);
  const reason = await bench.blocker({ isGaming: () => bench.isGamingNow(path.resolve(__dirname, "../..")),
    ramPercent: require("../self-work").systemRamPercent,
    backendModelUp: () => fetch("http://127.0.0.1:8090/health", {
      redirect: "error", signal: AbortSignal.timeout(2000),
    }).then(() => true, e => e.cause?.code !== "ECONNREFUSED") });
  if (reason) throw new Error(reason);
  const probe = async () => {
    const reads = [];
    for (const route of ["health", "props", "v1/models"]) {
      const r = await fetch("http://127.0.0.1:57670/" + route, { redirect: "error", signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error("HEALTH");
      reads.push(await r.json());
    }
    require("./specializer-live").identity(...reads);
  };
  await probe();
  const answer = await requestValue(model, prompt);
  await probe();
  return answer;
}

async function requestValue(model, prompt) {
  validateInputs([], model);
  const { port, name } = model;
  const { seed, temperature, max_tokens } = budget;
  const response = await fetch("http://127.0.0.1:" + port + "/v1/chat/completions", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(budget.timeout),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: name, seed, temperature, max_tokens, messages: [{ role: "user", content: prompt }] }),
  });
  assert(response.ok, "local endpoint failed");
  const parsed = require("./specializer-live").parse(await response.text(), name);
  if (parsed.error) throw new Error(parsed.error);
  return parsed.value;
}

function fixtureAnswer(prompt) {
  // A deterministic test double, deliberately sensitive to one hint.
  if (!prompt.includes("Check units") && !prompt.includes("offset")) return 0;
  if (prompt.includes("capacity")) return 7 * 8;
  if (prompt.includes("offset")) return 13 - 1;
  if (prompt.includes("timeout")) return 1000 / 4;
  return 1 + 16;
}

async function compare(task, ids, model) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mana-specialize-"));
  const repoRoot = path.join(root, "repo");
  const worktreesDir = path.join(root, "worktrees");
  const git = (...args) => execFileSync("git", args, { cwd: repoRoot, windowsHide: true, encoding: "utf8", stdio: "pipe" }).trim();
  const file = "node-bot/" + task.group + ".js";
  const test = "node-bot/test/check.js";
  const hiddenFrom = path.join(root, "hidden");
  try {
    fs.mkdirSync(path.join(repoRoot, "node-bot"), { recursive: true });
    fs.mkdirSync(path.join(hiddenFrom, "node-bot/test"), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, file), "module.exports = -1;\n");
    fs.copyFileSync(path.join(__dirname, "specializer-check.cjs"), path.join(hiddenFrom, test));
    const check = "node-bot/test/check.json";
    fs.writeFileSync(path.join(hiddenFrom, check), JSON.stringify({ file: path.basename(file), expected: task.expected }));
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.name=Bench", "-c", "user.email=bench@localhost", "-c", "commit.gpgSign=false", "commit", "-qm", "base");
    const c = { id: task.group, title: task.group, body: task.body, issue: task.issue, base: git("rev-parse", "HEAD"),
      hiddenFrom, hiddenTests: [test, check], fixFiles: [file], testCommand: "node test/check.js" };
    const rows = [];
    for (const id of ids) {
      let hidden, value;
      const prompt = promptFor(task, id);
      const result = await bench.runCase(c, {
        repoRoot, worktreesDir, approvalGate: bench.benchTestGate(worktreesDir), onEvent() {},
        observeHidden: h => { hidden = h; },
        async runLoop(_, policy, opts) {
          assert.equal(value, undefined);
          value = model === "fixture" ? fixtureAnswer(prompt) : await localAnswer(model, prompt);
          const calls = [
            ["self_work__files", { contains: task.group + ".js" }],
            ["self_work__plan", { steps: ["Set constant", "Verify value"], files: [file + ": requested constant"], no_test: "Bench supplies a hidden check" }],
            ["coding__propose_edit", { path: file, new_text: "module.exports = " + value + ";\n", summary: task.body }],
          ];
          for (const [i, [name, args]] of calls.entries()) {
            opts.onRound(i + 1, opts.maxRounds);
            await policy.executeTool(name, args);
          }
          return { content: "Proposed constant", rounds: calls.length };
        },
      });
      assert(!result.error && !result.toolErrors && !result.harnessErrors.length, result.error || "tool failed");
      assert.deepEqual(result.diff, { files: [file], added: 1, removed: 1 });
      assert.equal(hidden.tail.trim(), "observed=" + value);
      rows.push({ group: task.group, id, model, budget, prompt: hash(prompt), value, file: result.diff.files[0],
        observed: hidden.tail.trim(), change: result.patch.split(/\r?\n/).filter(line => /^[+-](?![+-])/.test(line)),
        tools: result.trace.map(t => t.name), exit: hidden.status });
    }
    return rows;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// Select using process exits. The independent verifier uses the actual edits instead.
function rank(rows, ids) {
  const totals = ids.map(id => rows.filter(row => row.id === id && row.exit === 0).length);
  const retained = rows.filter(row => row.id === baseline && row.exit === 0).map(row => row.group);
  const regressions = ids.filter(id => rows.some(row => row.id === id && retained.includes(row.group) && row.exit !== 0));
  const best = ids.filter((id, i) => totals[i] === Math.max(...totals) && !regressions.includes(id));
  return { totals, regressions, winner: best.length === 1 && best[0] !== baseline ? best[0] : null };
}

async function experiment(signals, model) {
  validateInputs(signals, model);
  const ids = [baseline, ...variants(signals)];
  assert(ids.length > 1, "no evidence for prompt work");
  const run = { version: 1, signals, model, dev: [], held: [] };
  for (const task of tasks.slice(0, 2)) run.dev.push(...await compare(task, ids, model));
  const dev = rank(run.dev, ids);
  const { winner } = dev;
  if (winner) for (const task of tasks.slice(2)) run.held.push(...await compare(task, [baseline, winner], model));
  const held = winner ? rank(run.held, [baseline, winner]) : null;
  run.decision = { dev, held, eligible: held?.winner || null };
  run.receipt = require("./specializer-receipt").mac("execution", run, true);
  verify(run);
  return run;
}
module.exports = { experiment, localAnswer, requestValue };
