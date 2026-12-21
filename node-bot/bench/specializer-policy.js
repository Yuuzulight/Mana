"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const hash = value => require("node:crypto").createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Project only evidence categories. Never store free text, paths, arguments or model replies.
function classify(row, trace = []) {
  if (row.passed !== false || row.claude) return null;
  const seen = new Set();
  let repeated = false;
  for (const call of trace) {
    if (!call.name || !call.args) continue;
    const key = hash([call.name, call.args]);
    if (seen.has(key)) repeated = true;
    seen.add(key);
  }
  let route = "insufficient", reason = "unknown";
  if (row.harnessErrors?.length || row.outside?.length || row.editErrors > 0) {
    route = "tool-code-proposal";
    reason = row.harnessErrors?.length ? "harness" : row.outside?.length ? "scope" : "edit";
  } else if (repeated || (row.maxRounds > 0 && row.rounds >= row.maxRounds)) {
    route = "prompt";
    reason = repeated ? "repeat" : "rounds";
  } else if (row.diff?.files?.length && row.lastTestPassed === true && row.hiddenTail) {
    route = "defer-weight-tuning";
    reason = "generalization-gap";
  }
  return { group: hash(String(row.id).split("-")[0]), route, reason };
}

function ingest(dir) {
  const decode = text => {
    try { return JSON.parse(text); } catch { throw new Error("INVALID_TRACE_JSON"); }
  };
  const report = decode(fs.readFileSync(path.join(dir, "report.json")));
  const unique = new Map();
  for (const row of report.results) {
    assert(typeof row.id === "string" && /^[\w-]{1,160}$/.test(row.id), "INVALID_TRACE_ID");
    const normalize = text => String(text ?? "").normalize("NFKC").toLowerCase().replace(/\d+/g, "#").replace(/[^a-z#]/g, "");
    const canonical = path.join(__dirname, "cases", row.id + ".json");
    const original = fs.existsSync(canonical) ? decode(fs.readFileSync(canonical, "utf8")) : {};
    const content = [row.body, row.prompt, row.question, original.body].filter(v => typeof v === "string" && /[a-z]/.test(normalize(v)));
    if (!content.length) throw new Error("MISSING_SOURCE_CONTENT");
    for (const task of tasks) {
      const labels = [row.group, row.family, row.id, row.issue, original.issue, original.family];
      if (labels.some(g => normalize(g).includes(task.group) ||
          String(g ?? "").normalize("NFKC").split(/\D+/).some(n => Number(n) === task.issue)) ||
          content.some(q => normalize(q).includes(normalize(task.body)))) {
        throw new Error("SOURCE_OVERLAP");
      }
    }
    const repeat = row.repeat ?? 1;
    assert(Number.isSafeInteger(repeat) && repeat > 0);
    const file = path.join(dir, row.id + (report.repeats > 1 ? "-r" + repeat : "") + ".trace.jsonl");
    const trace = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(decode) : [];
    const signal = classify(row, trace);
    if (signal) unique.set(hash(signal), signal);
  }
  return [...unique.values()].sort((a, b) => hash(a).localeCompare(hash(b)));
}

const hints = {
  "focus-v1": "Read the target once. Identify the required value from the stated constraints before editing.",
  "budget-v1": "Use one calculation and verify it once. Stop as soon as you have the requested literal.",
  "check-v1": "Check units and recompute the requested value independently. Do not repeat an unchanged action.",
};
function variants(signals) {
  const trigger = signals.find(s => s.reason === "repeat") || signals.find(s => s.route === "prompt");
  if (!trigger) return [];
  return trigger.reason === "repeat" ? ["check-v1", "focus-v1"] : ["budget-v1", "check-v1"];
}

function proposals(signals) {
  const actions = {
    "native-test": "Reproduce the failing scoped test and inspect the edit before proposing a regression fix.",
    "native-review": "Reproduce the rejected change and add a focused check for the review finding.",
    "native-action": "Reproduce the failed action in isolation and inspect its preconditions and error handling.",
    edit: "Reproduce the rejected edit and add argument validation or context diagnostics to the edit tool.",
    scope: "Reproduce the out-of-scope edit and check plan path validation before writes.",
    harness: "Reproduce the sandbox failure with the known-good oracle before evaluating the model.",
  };
  return signals.filter(s => s.route === "tool-code-proposal").map(s => ({
    group: s.group, proposal: actions[s.reason], status: "needs-review",
  }));
}

// Different problem families. No report text or bench issue becomes a task.
const tasks = [
  { group: "capacity", issue: 901, body: "Set capacity to the total slots in 7 racks of 8 slots.", expected: 56 },
  { group: "offset", issue: 902, body: "Set offset to the zero-based index of the 13th element.", expected: 12 },
  { group: "timeout", issue: 903, body: "Set timeout in milliseconds for a quarter second.", expected: 250 },
  { group: "mask", issue: 904, body: "Set mask to the decimal value with only bits 0 and 4 set.", expected: 17 },
];
const budget = Object.freeze({ seed: 42, temperature: 0, max_tokens: 64, attempts: 1, tools: 3, timeout: 540000 });
function wireBody(model, prompt) {
  const { seed, temperature, max_tokens } = budget;
  return JSON.stringify({ model: model.name, seed, temperature, max_tokens, messages: [{ role: "user", content: prompt }] });
}
const baseline = "baseline";
function promptFor(task, id) {
  return [task.body, hints[id], "Reply only with the decimal integer literal for the JavaScript constant."].filter(Boolean).join("\n");
}
function evidence(task, id, value, model) {
  assert(Number.isSafeInteger(value) && value >= 0 && value <= 999999);
  return { group: task.group, id, model, budget, prompt: hash(promptFor(task, id)), value,
    file: "node-bot/" + task.group + ".js", tools: ["self_work__files", "self_work__plan", "coding__propose_edit"],
    observed: "observed=" + value, change: ["-module.exports = -1;", "+module.exports = " + value + ";"],
    exit: value === task.expected ? 0 : 1 };
}

// Reconstruct the exact matrix and every expected test result from numeric edits.
function score(rows, suite, ids, model, run) {
  assert.equal(rows.length, suite.length * ids.length);
  const totals = ids.map(() => 0);
  const regressions = new Set();
  for (const [i, task] of suite.entries()) {
    const start = i * ids.length;
    for (const [j, id] of ids.entries()) {
      const row = rows[start + (i % 2 ? ids.length - 1 - j : j)];
      const expected = evidence(task, id, row.value, model);
      if (model !== "fixture") {
        const trial = run.trial + "." + task.group + "." + id;
        const value = require("./specializer-attestation").verifyExchange(row.capture, run.identity, wireBody({ name: "model.gguf" }, promptFor(task, id)), trial, true);
        assert.equal(value, row.value);
        expected.capture = row.capture;
      }
      assert.deepEqual(row, expected);
      if (row.value === task.expected) totals[j]++;
      else if (rows[start + (i % 2 ? ids.length - 1 : 0)].value === task.expected) regressions.add(id);
    }
  }
  const winners = ids.filter((id, j) => !regressions.has(id) && totals[j] > totals[0] && totals[j] === Math.max(...totals));
  return { totals, regressions: ids.filter(id => regressions.has(id)), winner: winners.length === 1 ? winners[0] : null };
}

function validateInputs(signals, model) {
  if (model !== "fixture") {
    assert.deepEqual(Object.keys(model).sort(), ["name", "port"]);
    assert(typeof model.name === "string" && /^[\w.-]{1,100}$/.test(model.name));
    assert(Number.isInteger(model.port) && model.port > 0 && model.port <= 65535);
  }
  const routes = { prompt: ["repeat", "rounds"], "tool-code-proposal": ["scope", "edit", "harness"],
    insufficient: ["unknown"], "defer-weight-tuning": ["generalization-gap"] };
  const groups = new Set();
  for (const { group, route, reason, ...extra } of signals) {
    assert.deepEqual(extra, {});
    assert(/^[a-f0-9]{64}$/.test(group) && routes[route]?.includes(reason));
    const key = group + reason;
    assert(!groups.has(key));
    groups.add(key);
    for (const t of tasks) assert(![hash(t.group), hash(String(t.issue))].includes(group), "source overlaps evaluation");
  }
  assert.equal(new Set(tasks.map(t => t.group)).size, tasks.length);
}

function verify(run) {
  const { receipt, ...body } = run;
  assert(typeof receipt === "string" && receipt === require("./specializer-receipt").mac("execution", body), "UNTRUSTED_EXECUTION");
  validateInputs(run.signals, run.model);
  assert.equal(run.version, 2);
  assert(run.scope === "numeric" || (run.model === "fixture" && run.scope === "coding"));
  assert(/^[a-f0-9]{48}$/.test(run.trial));
  if (run.model === "fixture") assert.equal(run.identity, null);
  else {
    require("./specializer-bridge").verifyTrial(run);
    if (run.model.name !== "cpu-fixture") {
      assert.deepEqual(run.model, { name: "model.gguf", port: 57670 });
      require("./specializer-attestation").verifyHoldouts(tasks.slice(2), run.trial);
    }
  }
  const ids = [baseline, ...variants(run.signals)];
  assert.equal(ids.length, 3);
  const dev = score(run.dev, tasks.slice(0, 2), ids, run.model, run);
  const held = dev.winner ? score(run.held, tasks.slice(2), [baseline, dev.winner], run.model, run) : null;
  if (!held) assert.deepEqual(run.held, []);
  const decision = { dev, held, eligible: held?.winner || null };
  assert.deepEqual(body, { version: 2, scope: run.scope, trial: run.trial, identity: run.identity, signals: run.signals, model: run.model, dev: run.dev, held: run.held, ...(run.model !== "fixture" ? { closure: run.closure } : {}), decision });
  return decision;
}
module.exports = { classify, ingest, hash, variants, tasks, hints, baseline, budget, wireBody, promptFor, score, verify, validateInputs, proposals };
