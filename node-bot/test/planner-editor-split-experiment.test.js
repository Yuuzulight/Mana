const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  buildPlanPrompt,
  buildDiffPrompt,
  runSingleModelPath,
  runPlannerEditorPath,
  checkDiffApplies,
  estimatePlanAdherence,
  runExperiment,
} = require("../tools/planner-editor-split-experiment");
const { makeLocalModel, prepareCase, benchmark } = require("../bench/planner-editor-bench");

// Fully fake checkDiffApplies deps -- no real scratch copy or git call in
// any of these tests, matching this file's whole point: validate the
// harness's own mechanics before it's ever pointed at real models/disk.
function fakeApplyDeps(applies, error = null) {
  return {
    createScratch: () => "/fake/scratch",
    removeScratch: () => {},
    writeFileSync: () => {},
    execSync: () => {
      if (!applies) {
        const e = new Error("patch failed");
        e.stderr = error || "error: patch does not apply";
        throw e;
      }
    },
  };
}

let clockValue;
function fakeNow() {
  return clockValue;
}

// 1. Clean diff, single-model path, applies successfully.
test("runSingleModelPath: clean diff applies successfully", async () => {
  clockValue = 1000;
  const callCoderModel = async () => {
    clockValue += 500;
    return "diff --git a/x.js b/x.js\n+real change";
  };
  const result = await runSingleModelPath("add a function", { callCoderModel, now: fakeNow });
  assert.equal(result.latencyMs, 500);
  const applyResult = checkDiffApplies(result.diff, { repoRoot: "/repo", ...fakeApplyDeps(true) });
  assert.equal(applyResult.applies, true);
});

// 2. Clean diff, split path, applies successfully, high plan adherence.
test("runPlannerEditorPath: plan and diff share vocabulary -> high adherence", async () => {
  clockValue = 0;
  const callQualityModel = async () => {
    clockValue += 200;
    return "Add a validateInput function to utils.js that checks the email format.";
  };
  const callCoderModel = async () => {
    clockValue += 300;
    return "diff --git a/utils.js b/utils.js\n+function validateInput(email) { /* checks email format */ }";
  };
  const result = await runPlannerEditorPath("validate emails", { callQualityModel, callCoderModel, now: fakeNow });
  assert.equal(result.planLatencyMs, 200);
  assert.equal(result.diffLatencyMs, 300);
  assert.equal(result.totalLatencyMs, 500);
  const adherence = estimatePlanAdherence(result.plan, result.diff);
  assert.ok(adherence > 0.3, `expected meaningful overlap, got ${adherence}`);
});

// 3. Malformed/garbage diff -- doesn't apply.
test("checkDiffApplies: garbage text reports applies:false with the underlying error", () => {
  const result = checkDiffApplies("this is not a diff at all", {
    repoRoot: "/repo",
    ...fakeApplyDeps(false, "error: corrupt patch"),
  });
  assert.equal(result.applies, false);
  assert.match(result.error, /corrupt patch/);
});

// 4. Empty diff response.
test("checkDiffApplies: empty diff is applies:false without even attempting git", () => {
  let execCalled = false;
  const deps = fakeApplyDeps(true);
  deps.execSync = () => {
    execCalled = true;
  };
  const result = checkDiffApplies("   ", { repoRoot: "/repo", ...deps });
  assert.equal(result.applies, false);
  assert.equal(result.error, "empty diff");
  assert.equal(execCalled, false);
});

// 5. Coder model throws -- single path error handling inside runExperiment.
test("runExperiment: a coder-model error on the single path doesn't lose the split path's result", async () => {
  clockValue = 0;
  const callCoderModel = async (prompt) => {
    if (!prompt.includes("plan for this change")) throw new Error("coder model unavailable");
    clockValue += 100;
    return "diff --git a/x.js b/x.js\n+ok";
  };
  const callQualityModel = async () => {
    clockValue += 50;
    return "a short plan";
  };
  const { results } = await runExperiment(
    [{ id: "case-1", task: "do something" }],
    { callCoderModel, callQualityModel, now: fakeNow, repoRoot: "/repo", ...fakeApplyDeps(true) },
  );
  assert.equal(results[0].single.error, "coder model unavailable");
  assert.equal("error" in results[0].split, false);
});

// 6. Quality model throws -- split path error handling.
test("runExperiment: a quality-model error surfaces as the split case's error, not a thrown exception", async () => {
  clockValue = 0;
  const callQualityModel = async () => {
    throw new Error("quality model timed out");
  };
  const callCoderModel = async () => {
    clockValue += 100;
    return "diff --git a/x.js b/x.js\n+ok";
  };
  const { results } = await runExperiment(
    [{ id: "case-1", task: "do something" }],
    { callCoderModel, callQualityModel, now: fakeNow, repoRoot: "/repo", ...fakeApplyDeps(true) },
  );
  assert.equal(results[0].split.error, "quality model timed out");
  assert.equal("error" in results[0].single, false);
});

// 7. Diff completely ignores the plan -- low adherence.
test("estimatePlanAdherence: unrelated plan and diff score low", () => {
  const plan = "Refactor the authentication middleware to support OAuth tokens.";
  const diff = "diff --git a/README.md b/README.md\n+Added a typo fix in the changelog section.";
  const adherence = estimatePlanAdherence(plan, diff);
  assert.ok(adherence < 0.2, `expected low overlap, got ${adherence}`);
});

// 8. Plan closely followed -- high adherence (same idea as #2, phrased as
// its own explicit adherence-only check).
test("estimatePlanAdherence: near-identical vocabulary scores high", () => {
  const plan = "Add input validation to the signup form handler.";
  const diff = "diff --git a/signup.js b/signup.js\n+// Added input validation to the signup form handler.";
  const adherence = estimatePlanAdherence(plan, diff);
  assert.ok(adherence > 0.8, `expected near-total overlap, got ${adherence}`);
});

// 9. Aggregate summary across a mix of successes and failures.
test("runExperiment: model errors count against apply rate while latency uses completed attempts", async () => {
  clockValue = 0;
  let callCount = 0;
  const callCoderModel = async (prompt) => {
    callCount++;
    if (prompt.includes("case-2") && !prompt.includes("plan for this change")) {
      throw new Error("boom");
    }
    clockValue += 100;
    return callCount % 2 === 0
      ? "not a real diff"
      : "diff --git a/x.js b/x.js\n+ok";
  };
  const callQualityModel = async () => {
    clockValue += 50;
    return "a plan";
  };
  const applyDeps = { execSync: (cmd, opts) => {
    // Fail the "not a real diff" case, succeed the other -- distinguished
    // by reading the patch file writeFileSync stored, matching real
    // git-apply's real behavior of failing on bad content.
    if (lastWrittenDiff.includes("not a real diff")) {
      const e = new Error("fail");
      e.stderr = "error: malformed patch";
      throw e;
    }
  } };
  let lastWrittenDiff = "";
  const { summary } = await runExperiment(
    [
      { id: "case-1", task: "case-1 task" },
      { id: "case-2", task: "case-2 task" },
    ],
    {
      callCoderModel,
      callQualityModel,
      now: fakeNow,
      repoRoot: "/repo",
      createScratch: () => "/fake/scratch",
      removeScratch: () => {},
      writeFileSync: (p, content) => {
        lastWrittenDiff = content;
      },
      execSync: applyDeps.execSync,
    },
  );
  // case-2's single path errors out (coder throws) -- summary must still
  // reflect case-1's real numbers, not be dragged to null/NaN by the error.
  assert.equal(summary.caseCount, 2);
  assert.equal(summary.single.meanLatencyMs, 100);
  assert.equal(summary.single.modelErrorCount, 1);
  assert.equal(summary.single.applySuccessRate, 0.5);
  assert.equal(summary.split.meanPlanLatencyMs, 50);
});

// 10. buildPlanPrompt/buildDiffPrompt shape checks -- the actual prompts
// sent to models, worth locking down since a malformed prompt would
// silently invalidate every measurement the harness produces.
test("buildPlanPrompt asks for a plan, not a diff; buildDiffPrompt without a plan omits the plan section", () => {
  const planPrompt = buildPlanPrompt("add a feature");
  assert.match(planPrompt, /Do not write the actual diff/);
  assert.match(planPrompt, /add a feature/);

  const diffPromptNoPlan = buildDiffPrompt("add a feature", null);
  assert.doesNotMatch(diffPromptNoPlan, /plan for this change/);

  const diffPromptWithPlan = buildDiffPrompt("add a feature", "step 1: do the thing");
  assert.match(diffPromptWithPlan, /plan for this change/);
  assert.match(diffPromptWithPlan, /step 1: do the thing/);
});

test("the local model adapter sends no credentials and refuses external endpoints or redirects", async () => {
  assert.throws(() => makeLocalModel("https://example.com/v1", "coder"), /loopback|127\.0\.0\.1/);
  assert.throws(() => makeLocalModel("http://test:secret@127.0.0.1:8091/v1", "coder"), /127\.0\.0\.1/);
  let request;
  const model = makeLocalModel("http://127.0.0.1:8091/v1/", "coder", async (url, options) => {
    request = { url: String(url), ...options };
    return Response.json({ choices: [{ message: { content: "a local response" } }] });
  });
  assert.equal(await model("test prompt"), "a local response");
  assert.equal(request.url, "http://127.0.0.1:8091/v1/chat/completions");
  assert.equal(request.redirect, "error");
  assert.equal(request.headers.Authorization, undefined);
  assert.equal(JSON.parse(request.body).model, "coder");
});

test("fixed self-work cases alternate order on identical source, validate real Git patches, and leave the original alone", async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mana-planner-editor-fixture-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "--quiet");
  git("config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(repo, "counter.js"), "exports.count = () => 1;\n");
  fs.writeFileSync(path.join(repo, "secret-check.js"), "private expected result\n");
  git("add", ".");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "Fixture");
  const base = git("rev-parse", "HEAD");
  assert.throws(() => prepareCase(repo, {
    id: "missing", base: "0".repeat(40), fix: "fixed", fixFiles: ["counter.js"],
  }), /missing base commit/);

  const testCase = prepareCase(repo, {
    id: "fixture", title: "Increment the counter", body: "Return a count of two.", base,
    fix: "fixed", fixFiles: ["counter.js", "secret-check.js"], hiddenTests: ["secret-check.js"],
  });
  const calls = [];
  const validDiff = ["diff --git a/counter.js b/counter.js", "--- a/counter.js", "+++ b/counter.js",
    "@@ -1 +1 @@", "-exports.count = () => 1;", "+exports.count = () => 2;", ""].join("\n");
  const outsideDiff = ["diff --git a/secret-check.js b/secret-check.js", "--- a/secret-check.js", "+++ b/secret-check.js",
    "@@ -1 +1 @@", "-private expected result", "+replaced", ""].join("\n");
  const { results, summary } = await benchmark(repo, [testCase], {
    repeat: 2,
    callQualityModel: async (prompt) => {
      calls.push(["planner", prompt]);
      return "Change the returned count in counter.js.";
    },
    callCoderModel: async (prompt) => {
      const isSplit = prompt.includes("A plan for this change");
      calls.push([isSplit ? "split" : "single", prompt]);
      return calls.length === 5 ? outsideDiff : validDiff;
    },
  });
  assert.deepEqual(calls.map(([arm]) => arm), ["single", "planner", "split", "planner", "split", "single"]);
  assert.deepEqual(results.map(({ order }) => order), [["single", "split"], ["split", "single"]]);
  for (const [, prompt] of calls) {
    assert.match(prompt, /exports\.count = \(\) => 1/);
    assert.doesNotMatch(prompt, /private expected result/);
  }
  assert.equal(summary.single.applySuccessRate, 1);
  assert.equal(summary.split.applySuccessRate, 0.5);
  assert.equal(summary.comparedPatchCount, 1);
  assert.equal(summary.matchedPatchCount, 1);
  assert.match(results[1].split.applyCheck.error, /outside the supplied/);
  assert.equal(git("worktree", "list").split("\n").length, 1);
  assert.equal(git("status", "--porcelain"), "");
});
