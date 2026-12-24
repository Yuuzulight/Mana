// #1203 (part of #1202): a fixed benchmark for self-work. Each case in
// bench/cases is a merged fix whose test fails at the fix's parent. Mana
// gets the issue's text in a throwaway worktree at that parent and
// self-work's own loop runs on it in bench mode (no push, no PR, no gh);
// then the fix's tests are copied in and run, and a JSON + Markdown report
// says how she did. One case at a time, at below-normal priority, on her
// chat model in a llama-server of the bench's own (never the backend's).
//
//   node bench/self-work-bench.js [--case <id>]... [--kind <kind>]...
//     [--repeat N] [--model <gguf>] [--context N] [--max-minutes N] [--no-time-limit] [--label <name>]
//     [--server-args "<extra llama-server flags, space- or comma-separated>"] [--attempts N]
//     [--round-scale X]   (each case's round budget times X, to see whether a budget held a model back)
//     [--setup <name>]   (worktree folders bench-<name>-<case>, so setups can run side by side;
//                         flash-claude, with --remote deepseek-flash: a case Flash doesn't pass goes to Claude Code
//                         on her Claude subscription (MANA_CLAUDE_CODE_MODEL, sonnet by default); its usage limit ends the run)
//     [--orchestrate <model> [--worker <model>]]   (her loop run by <model> with no edit tool and a delegate tool; the worker, flash unless named, makes the edits)
//     [--helper-model <model>]   (with --remote: that model also does her goal check and tool-call repair, and reviews her edits unless --reviewer says otherwise; nothing local runs)
//     [--reviewer <model>]   (with --remote: that DeepSeek model reviews her edits, so no local model is loaded)
//     [--no-round-cap]   (no round limit: the run ends when it hands in, is stuck, fills its context or runs out of time)
//     [--time-warn-only]   (with --time-by-estimate: only the warning at the estimate; --max-minutes is then the stop, a guard against a hang)
//     [--time-by-estimate]   (each case's time: a warning at its estimate, a hard stop at twice that; --max-minutes is ignored)
//     [--no-time-limit]   (no wall-clock stop per case; estimates remain warnings only)
//     [--no-ram-pause]   (remote-only runs: keep measuring RAM, but do not pause the agent loop for host RAM)
//     [--ignore-peak-hours]   (remote runs may start and continue during peak pricing hours)
//     [--out <dir>] [--verify]
//     [--cases <dir>]   (bench/generated/cases for bench/gen's tasks)
//     [--check]   (the preflight only: no model, no runs)
//
// #1467: before any GPU time, bench/preflight.js checks the harness (the
// sandbox's copy-source approval, a real sandboxed test in a bench worktree,
// the model file and --server-args) and that every case is sound (cached);
// unsound cases are left out of the run and listed in the report. Once the
// model is up, it must make one tool call the loop parses. A run a game or
// RAM paused is run again, not scored; a harness error (the sandbox, not the
// model) stops the bench. Every tool call goes in <run>.trace.jsonl.
//
// #1221: cases have a kind (node-bug, node-feature, multi-file, launcher,
// live); each runs --repeat times (model output varies); --model and
// --context pick the configuration. The report (bench/results/<label> by
// default) has pass@1, pass@k and the spread per configuration and kind, a
// failure kind for each failed run, and its cost (wall, rounds, calls,
// tokens, peak VRAM and RAM).
//
// --verify checks the cases themselves instead: the hidden tests fail at
// the base commit and pass with the fix's files. A live case (no merged
// fix yet, fix: null) keeps its hidden tests in bench/hidden/<id>/ and
// only has to fail at the base. A case with a fix can keep its hidden tests
// there too, when the fix's own tests don't check the behaviour.
//
// #1406/#1411: --remote <model> [--thinking on|off] runs her loop on that
// DeepSeek model instead of her local one, with her local reviewer on the
// bench's own llama-server (so --model, --context and --server-args still
// pick that). It needs the DeepSeek key in Settings and spends real money:
// each run's tokens and dollars go in the report and in API spending (use:
// bench). Off-peak is half price. --max-usd N stops the run once it has spent N.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const { createSelfWork, testEnv, systemRamPercent } = require("../self-work");
const { tokensOf, costOf, isPeak, minutesToPeak, createApiSpending } = require("../api-spending");

const CASES_DIR = path.join(__dirname, "cases");
const HIDDEN_DIR = path.join(__dirname, "hidden");
const RESULTS_DIR = path.join(__dirname, "results");
const HIDDEN_TEST_TIMEOUT_MS = 10 * 60 * 1000;
// Preflight must not hold an entire remote run hostage to one broken or slow
// hidden test. A timeout excludes that case with evidence; it never blocks the
// model benchmark indefinitely.
const PREFLIGHT_TEST_TIMEOUT_MS = 2 * 60 * 1000;
// Not the backend's 8090, so the two never share a server.
const BENCH_LLAMA_PORT = "8097";
const BACKEND_LLAMA_PORT = 8090;
// The bench's own limit for starting a case (self-work's 85% inside her
// run is unchanged).
const BENCH_MAX_RAM_PERCENT = 90;
// #1467: rounds to look around and test on top of the least a case takes.
const EXPLORE_ROUNDS = 20;
// A case's expected time: the rounds a run needs (the fix's, plus looking around) at the pace DeepSeek's thinking runs
// went at in the 2026-10-11 run (6-86 s a round, 35 s on average, 45 s here to leave room), up to the next 5 minutes.
const SECONDS_PER_ROUND = 45;
const PEAK_HOLD_MINUTES = 30;
function caseEstimateMs(c) {
  return Math.ceil(((c.minRounds || 0) + EXPLORE_ROUNDS) * SECONDS_PER_ROUND / 300) * 300 * 1000;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: "pipe", maxBuffer: 64 * 1024 * 1024 }).trim();
}

// #1249: a case's id names its worktree folder and its hidden tests are
// written and deleted inside one, so neither may be absolute or climb out.
const badPath = (p) => typeof p !== "string" || !p || path.posix.isAbsolute(p) || path.win32.isAbsolute(p) || p.split(/[\\/]/).includes("..");

function loadCases(dir = CASES_DIR) {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => {
      const c = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if (!/^[\w.-]+$/.test(String(c.id)) || String(c.id).includes("..")) throw new Error(`${f}: bad case id ${JSON.stringify(c.id)}`);
      const bad = (c.hiddenTests || []).find(badPath);
      if (bad !== undefined) throw new Error(`${f}: hidden test ${JSON.stringify(bad)} must be a relative path inside the repo`);
      // A live case's hidden tests live in the bench folder; so do a fixed
      // case's when that folder exists.
      const hiddenFrom = path.join(HIDDEN_DIR, c.id);
      return c.fix && !fs.existsSync(hiddenFrom) ? c : { hiddenFrom, ...c };
    });
}

// A detached worktree at the base commit, with node-bot's packages linked in.
// #1452: on Windows her test runs wait for an approval (#352). The bench
// approves its own, within one scope: the sandboxed run (AppContainer,
// disposable workspace) of tests in one of its throwaway bench worktrees.
// An unrestricted rerun, any other request or another folder is refused
// and fails that run, as a denial would.
// #1406: under --setup flash-claude it also approves her Claude Code handoffs:
// starting that run is the approval for its own handoffs.
function benchTestGate(worktreesDir, { claude = false } = {}) {
  const executors = new Map();
  const inBench = (cwd) => {
    const rel = path.relative(worktreesDir, path.resolve(String(cwd || "")));
    return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel) && rel.split(path.sep)[0].startsWith("bench-");
  };
  return {
    registerExecutor: (type, fn) => executors.set(type, fn),
    async requestApproval(type, { payload } = {}) {
      if (type === "self-work-claude") {
        if (!claude || !executors.has(type)) return { status: "blocked", reason: "the bench hands a case to Claude Code only under --setup flash-claude" };
        return { status: "approved", result: await executors.get(type)(payload) };
      }
      if (type !== "self-work-sandbox-tests" || !executors.has(type)) return { status: "blocked", reason: `the bench approves only its sandboxed tests, not ${type}` };
      if (payload?.unrestricted) return { status: "blocked", reason: "the bench never approves an unrestricted test run" };
      if (!inBench(payload?.cwd)) return { status: "blocked", reason: `tests outside the bench's own worktrees: ${payload?.cwd}` };
      return { status: "approved", result: await executors.get(type)(payload) };
    },
    listPending: () => [],
  };
}

// A case's hidden tests are the bench's to run, not hers to change: a write to one is refused the way her other
// guardrails are, so she can't make a test pass by editing it. Everything else is her usual guard.
function hiddenTestGuard(c, wt) {
  const base = require("../protected-paths");
  const hidden = new Map((c.hiddenTests || []).map((rel) => [path.resolve(wt, rel).toLowerCase(), rel]));
  const label = (rel) => `the case's hidden test ${rel}`;
  return {
    ...base,
    protectedPathFor(full) {
      const rel = hidden.get(path.resolve(full).toLowerCase());
      return rel ? label(rel) : base.protectedPathFor(full);
    },
    protectedPathMessage(entry) {
      return entry.startsWith("the case's hidden test ")
        ? `${entry} is the bench's, not mine to change; change the code it tests`
        : base.protectedPathMessage(entry);
    },
  };
}

function makeWorktree(repoRoot, wt, base) {
  if (fs.existsSync(wt)) removeWorktree(repoRoot, wt);
  git(repoRoot, "worktree", "add", "--detach", wt, base);
  const modules = path.join(repoRoot, "node-bot", "node_modules");
  if (fs.existsSync(modules)) fs.symlinkSync(fs.realpathSync(modules), path.join(wt, "node-bot", "node_modules"), "junction");
  // #937: the launcher restores Folio from folio-feed\, which is gitignored, so a fresh worktree has none and
  // NuGet fails on the missing source (NU1301). A copy, not a link: it's a few packages and stays inside the worktree.
  const feed = path.join(repoRoot, "windows-native-launcher", "folio-feed");
  if (fs.existsSync(feed)) fs.cpSync(feed, path.join(wt, "windows-native-launcher", "folio-feed"), { recursive: true });
  // Its build fetches its ONNX models when they're missing (gitignored); a fetch outlives a timed-out test run
  // and locks the next build out of its own files. The main checkout's copies make that a no-op.
  const assets = path.join(repoRoot, "windows-native-launcher", "assets");
  for (const rel of fs.existsSync(assets) ? fs.readdirSync(assets, { recursive: true }) : []) {
    const to = path.join(wt, "windows-native-launcher", "assets", rel);
    if (!rel.endsWith(".onnx") || fs.existsSync(to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(assets, rel), to);
  }
  // A case's base can predate the .gitignore lines for these copies; they're never part of her diff.
  const exclude = path.resolve(wt, git(wt, "rev-parse", "--git-path", "info/exclude"));
  const lines = ["/windows-native-launcher/folio-feed/", "/windows-native-launcher/assets/**/*.onnx"];
  const have = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf8") : "";
  const missing = lines.filter((l) => !have.split(/\r?\n/).includes(l));
  if (missing.length) {
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    fs.appendFileSync(exclude, `${have && !have.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
  }
}

// The junction goes first and on its own, so nothing recurses into the
// live packages behind it. (A non-recursive Directory.Delete can only
// remove the link, or fail on a real folder.)
function removeWorktree(repoRoot, wt) {
  const link = path.join(wt, "node-bot", "node_modules");
  if (fs.existsSync(link)) {
    if (process.platform === "win32") {
      execFileSync("powershell", ["-NoProfile", "-Command", `[System.IO.Directory]::Delete('${link.replace(/'/g, "''")}')`], {
        windowsHide: true,
      });
    } else {
      fs.unlinkSync(link);
    }
  }
  try {
    git(repoRoot, "worktree", "remove", "--force", wt);
  } catch {
    // Windows frees a dotnet test host's files a moment after it exits (EBUSY/ENOTEMPTY).
    fs.rmSync(wt, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    git(repoRoot, "worktree", "prune");
  }
}

// #1231: a generated case is a bug patched into the base (its `mutation`),
// with the tests that catch it taken out until she's done, committed in the
// throwaway worktree so a reset to HEAD (her best-of-N) keeps both. Returns
// what her diff is taken against: that commit, or the base for a real case.
function applyMutation(wt, c) {
  if (!c.mutation) return c.base;
  execFileSync("git", ["apply", "--whitespace=nowarn"], { cwd: wt, input: c.mutation, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  for (const rel of c.hiddenTests) fs.rmSync(path.join(wt, rel), { force: true });
  git(wt, "add", "-A");
  git(wt, "-c", "user.name=bench", "-c", "user.email=bench@localhost", "commit", "-q", "--no-verify", "-m", `bench: ${c.id}`);
  return git(wt, "rev-parse", "HEAD");
}

// From its hiddenFrom folder when it has one, else the fix's commit.
function copyHiddenTests(repoRoot, wt, c) {
  for (const rel of c.hiddenTests) {
    const full = path.join(wt, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const text = c.hiddenFrom ? fs.readFileSync(path.join(c.hiddenFrom, rel), "utf8") : git(repoRoot, "show", `${c.fix}:${rel}`) + "\n";
    fs.writeFileSync(full, text);
  }
}

function runHiddenTests(wt, c, timeoutMs = HIDDEN_TEST_TIMEOUT_MS) {
  const started = Date.now();
  let r;
  try {
    r = spawnSync(c.testCommand, {
      cwd: path.join(wt, "node-bot"),
      shell: true,
      windowsHide: true,
      encoding: "utf8",
      env: testEnv(process.env),
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    const output = `${error.stdout || ""}${error.stderr || ""}`;
    const timedOut = error.code === "ETIMEDOUT" || /timed out/i.test(error.message || "");
    return {
      passed: false,
      timedOut,
      ms: Date.now() - started,
      tail: `${timedOut ? `test timed out after ${timeoutMs}ms` : error.message}\n${output}`.slice(-1500),
    };
  }
  const output = `${r.stdout || ""}${r.stderr || ""}`;
  return { passed: r.status === 0, status: r.status, timedOut: r.error?.code === "ETIMEDOUT", ms: Date.now() - started, tail: output.slice(-1500) };
}

// Everything she changed against the base, as the PR would carry it.
function diffAgainst(wt, base) {
  git(wt, "add", "-A");
  const files = [];
  let added = 0;
  let removed = 0;
  for (const line of git(wt, "-c", "core.quotePath=false", "diff", "--cached", "--numstat", "--no-renames", base).split(/\r?\n/)) {
    const [a, d, file] = line.split("\t");
    if (!file) continue;
    files.push(file);
    added += Number(a) || 0;
    removed += Number(d) || 0;
  }
  return { files, added, removed, patch: git(wt, "diff", "--cached", base) };
}

const BENCH_GAMES = ["League of Legends.exe", "LeagueClient.exe"];

function isGamingNow(repoRoot) {
  if (process.platform !== "win32") return false;
  // The bench pauses for the games the backend knows, and for these (League isn't in the wiki list yet).
  const names = [...require("../game-wikis").loadGameWikis(path.join(repoRoot, "node-bot", "data", "game-wikis.json")).processes, ...BENCH_GAMES];
  const running = execFileSync("tasklist", ["/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true }).toLowerCase();
  return names.some((n) => running.includes(`"${n}"`));
}

// Why a case shouldn't start now, or null. The backend's own chat model
// being up means she's in use: the bench's model would take the VRAM her
// next reply needs.
const GAMING = "a game is running";
// Tool errors that are the harness's, not the model's.
const HARNESS_ERROR = /Copy would leave the approved source|Invalid sandbox copy-source|Native execution helper is unavailable|AppContainer|Disposable workspace copy exceeds|Self-work tests require the approval gate|ENOSPC/i;
async function blocker({ isGaming, ramPercent, backendModelUp }) {
  if (isGaming()) return GAMING;
  const ram = ramPercent();
  if (ram > BENCH_MAX_RAM_PERCENT) return `RAM is at ${ram}%`;
  if (await backendModelUp()) return "the backend's chat model is loaded";
  return null;
}

// One case. deps: repoRoot, worktreesDir, runLoop, and optionally
// reviewEdit, isGaming, ramPercent, runTests, tokens (a {prompt, completion,
// peak, textCalls}
// counter the model's fetch adds to).
async function runCase(c, deps) {
  const { repoRoot, worktreesDir } = deps;
  const wt = path.join(worktreesDir, `${deps.prefix || "bench-"}${c.id}`);
  makeWorktree(repoRoot, wt, c.base);
  const tokens = deps.tokens || { prompt: 0, completion: 0, peak: 0, textCalls: 0 };
  tokens.peak = 0;
  const before = { ...tokens };
  try {
    const start = applyMutation(wt, c);
    // Counted here, so a loop that throws still reports what it did.
    const calls = { total: 0, errors: 0, editErrors: 0, harness: [], samples: [], trace: [] };
    const clip = (v) => (typeof v === "string" ? v : JSON.stringify(v) ?? "").slice(0, 2000);
    const counted = (policy) => ({
      ...policy,
      async executeTool(name, args) {
        calls.total += 1;
        const at = Date.now();
        try {
          const out = await policy.executeTool(name, args);
          calls.trace.push({ n: calls.total, ms: Date.now() - at, name, args: clip(args), result: clip(out) });
          return out;
        } catch (e) {
          calls.trace.push({ n: calls.total, ms: Date.now() - at, name, args: clip(args), error: clip(e.message) });
          if (HARNESS_ERROR.test(e.message)) calls.harness.push(`${name}: ${String(e.message).slice(0, 200)}`);
          calls.errors += 1;
          if (name === "coding__propose_edit") calls.editErrors += 1;
          // What went wrong, for the report: the first few.
          if (calls.samples.length < 5) calls.samples.push(`${name}: ${String(e.message).slice(0, 160)}`);
          throw e;
        }
      },
    });
    const peaks = watchPeaks(deps.sample);
    const estimateMs = deps.timeByEstimate ? caseEstimateMs(c) : null;
    const caseMaxMs = estimateMs && !deps.timeWarnOnly ? 2 * estimateMs : deps.maxMs;
    const overTimer = estimateMs ? setTimeout(() => console.log(`[bench ${c.id}] past its ${estimateMs / 60000}-minute estimate${deps.timeWarnOnly ? "" : `; it stops at ${2 * estimateMs / 60000} minutes`}`), estimateMs) : null;
    overTimer?.unref();
    const selfWork = createSelfWork({
      repoRoot,
      worktreesDir,
      // A wall-clock cap per run (goal mode ends gracefully at it), so one
      // run of full-suite test runs can't hold the batch for an hour.
      runLoop: (prompt, policy, opts) => deps.runLoop(prompt, counted(policy), { ...opts, ...(caseMaxMs ? { maxMs: caseMaxMs } : {}), benchCase: c }),
      reviewEdit: deps.reviewEdit,
      isGaming: deps.isGaming,
      ramPercent: deps.ramPercent,
      runTests: deps.runTests,
      approvalGate: deps.approvalGate,
      claudeRunner: deps.claudeRunner,
      claudeModel: deps.claudeModel,
      protectedPaths: hiddenTestGuard(c, wt),
      onEvent: deps.onEvent || ((run, text) => console.log(`[bench ${c.id}] ${text}`)),
    });
    // The interface the hidden tests call (names, options, messages), when
    // the issue leaves it open, so a sound fix isn't failed on naming.
    let body = c.interface ? `${c.body}\n\nThe tests for this will use: ${c.interface}` : c.body;
    // The hidden tests are swapped in after the run and can't be edited: say so, so no round goes on trying.
    if (deps.orchestrated) body += `\n\n${ORCHESTRATOR_NOTE}`;
    if (c.hiddenTests?.length) body += `\n\n${c.hiddenTests.join(", ")} will be replaced by the real test${c.hiddenTests.length > 1 ? "s" : ""} and can't be edited: write any test of your own in a new file.`;
    const started = Date.now();
    // #1467: a case's minRounds is what its merged fix takes through her tools (the oracle); every run gets
    // that and EXPLORE_ROUNDS more, so a budget never decides a case on its own.
    const issue = { number: c.issue, title: c.title, body, ...(deps.noRoundCap ? { maxRounds: 1000 } : c.minRounds ? { maxRounds: Math.round((c.minRounds + EXPLORE_ROUNDS) * (deps.roundScale || 1)) } : {}) };
    // #1247: --attempts N is her best-of-N (where self-work has it).
    const { reply, run, error } = await selfWork.bench(issue, wt, { attempts: deps.attempts || 1, claude: Boolean(deps.claude) });
    const wallMs = Date.now() - started;
    clearTimeout(overTimer);
    const peak = await peaks.stop();
    const contextSize = deps.contextSize ? await deps.contextSize() : null;
    const diff = diffAgainst(wt, start);
    const allowed = new Set([...c.fixFiles, ...c.hiddenTests]);
    copyHiddenTests(repoRoot, wt, c);
    const hidden = runHiddenTests(wt, c);
    deps.observeHidden?.(hidden);
    const result = {
      id: c.id,
      kind: c.kind || "",
      repeat: deps.repeat || 1,
      passed: hidden.passed,
      rounds: run.round,
      maxRounds: run.maxRounds,
      attempts: run.attempts?.length || 1,
      toolCalls: calls.total,
      // Calls that threw: a bad path, an edit whose old_text didn't match.
      toolErrors: calls.errors,
      editErrors: calls.editErrors,
      errorSamples: calls.samples,
      // The harness failing her (the sandbox, the test runner), not the model.
      harnessErrors: calls.harness,
      wallMs,
      ...(estimateMs ? { estimateMs, overEstimate: wallMs > estimateMs } : {}),
      peakVramMb: peak.vramMb,
      peakRamPercent: peak.ramPercent,
      contextSize,
      tokens: {
        prompt: tokens.prompt - before.prompt,
        completion: tokens.completion - before.completion,
        // The biggest single prompt: how close she came to the context.
        peak: tokens.peak,
        // Replies with a tool call written into the text instead of tool_calls.
        textCalls: tokens.textCalls - before.textCalls,
        // Generated tokens per second over the run.
        tps: tokens.genMs > (before.genMs || 0) ? Math.round(((tokens.genN - (before.genN || 0)) / (tokens.genMs - (before.genMs || 0))) * 10000) / 10 : null,
      },
      diff: { files: diff.files, added: diff.added, removed: diff.removed },
      // #1467: tests she adds for her change aren't outside it.
      outside: diff.files.filter((f) => !allowed.has(f) && !/(^|\/)tests?\/|\.test\.[cm]?js$|Tests?\.cs$/i.test(f)),
      // How her loop ended: finished, or why not.
      ended: error
        ? "error"
        : run.halt?.state || (run.refuted ? "refuted" : run.finished && !/^Not done yet/i.test(reply?.content || "") ? "finished" : "not-finished"),
      lastTestPassed: run.lastTestPassed,
      error: error ? error.slice(0, 300) : undefined,
      summary: String(reply?.content || "").slice(0, 600),
      patch: diff.patch,
      trace: calls.trace,
      hiddenTail: hidden.passed ? "" : hidden.tail,
    };
    if (run?.claude) result.claude = run.claude;
    result.failure = failureKind(result, c);
    return result;
  } finally {
    removeWorktree(repoRoot, wt);
  }
}

// #1221: why a run failed, first match wins. Scope creep is a failed run
// that touched files the real fix didn't (a passing one only notes it).
function failureKind(r, c) {
  if (r.passed) return null;
  if (r.harnessErrors?.length) return "harness error";
  const overflow = /outgrew the model's context|exceeds the available context/i.test(`${r.summary} ${r.error || ""}`);
  if (overflow || (r.contextSize && r.tokens.peak >= 0.78 * r.contextSize)) return "context overflow";
  if (r.ended === "stuck") return "stuck";
  if (r.ended === "refuted") return "no valid edit: reviewer refusal";
  if (/parse tool call/i.test(r.error || "")) return "no valid edit: parse failure";
  if (r.ended === "error") return "error";
  if (!r.diff.files.length) {
    if (r.editErrors) return "no valid edit: bad arguments";
    // The forced final answer after the last round often holds one more
    // call in its text; that's running out of rounds, not a parse failure.
    if (r.maxRounds && r.rounds >= r.maxRounds) return "out of rounds";
    if (r.tokens.textCalls) return "no valid edit: parse failure";
    return "no valid edit";
  }
  const code = c.fixFiles.filter((f) => /\.(js|cs|ts|ps1|py)$/.test(f));
  if (code.length && !r.diff.files.some((f) => code.includes(f))) return "wrong file";
  if (r.maxRounds && r.rounds >= r.maxRounds && r.ended !== "finished") return "out of rounds";
  if (r.outside.length) return "scope creep";
  return "tests fail";
}

// Peak VRAM (MB used, from nvidia-smi) and system RAM while a case runs.
// sample: async () => ({ vramMb, ramPercent }), every 5 seconds.
function watchPeaks(sample) {
  const peak = { vramMb: null, ramPercent: null };
  if (!sample) return { stop: async () => peak };
  const take = async () => {
    const s = await sample().catch(() => null);
    if (!s) return;
    if (s.vramMb != null) peak.vramMb = Math.max(peak.vramMb ?? 0, s.vramMb);
    if (s.ramPercent != null) peak.ramPercent = Math.max(peak.ramPercent ?? 0, s.ramPercent);
  };
  const first = take();
  const timer = setInterval(take, 5000);
  return {
    async stop() {
      clearInterval(timer);
      await first;
      await take();
      return peak;
    },
  };
}

function sampleMachine() {
  const { execFile } = require("node:child_process");
  return new Promise((resolve) => {
    execFile("nvidia-smi", ["--query-gpu=memory.used", "--format=csv,noheader,nounits"], { windowsHide: true }, (err, out) => {
      resolve({ vramMb: err ? null : Number(String(out).trim().split(/\r?\n/)[0]) || null, ramPercent: systemRamPercent() });
    });
  });
}

// The case itself is sound: its hidden tests fail at the base and pass
// once the fix's own files are in.
function verifyCase(c, { repoRoot, worktreesDir, verifyPrefix }) {
  const wt = path.join(worktreesDir, `${verifyPrefix || "bench-verify-"}${c.id}`);
  makeWorktree(repoRoot, wt, c.base);
  try {
    applyMutation(wt, c);
    copyHiddenTests(repoRoot, wt, c);
    const atBase = runHiddenTests(wt, c, PREFLIGHT_TEST_TIMEOUT_MS);
    if (!c.fix) return { id: c.id, ok: !atBase.passed && !atBase.timedOut, failsAtBase: !atBase.passed, passesWithFix: null, tail: atBase.tail };
    git(wt, "checkout", c.fix, "--", ...c.fixFiles);
    const withFix = runHiddenTests(wt, c, PREFLIGHT_TEST_TIMEOUT_MS);
    return { id: c.id, ok: !atBase.passed && withFix.passed, failsAtBase: !atBase.passed, passesWithFix: withFix.passed, tail: withFix.passed ? "" : withFix.tail };
  } finally {
    // A worktree left behind is a disk problem, not the case's verdict.
    try {
      removeWorktree(repoRoot, wt);
    } catch (e) {
      console.warn(`Couldn't remove ${wt}: ${e.message}`);
    }
  }
}

// #1221: pass@1 (the mean over repeats), pass@k (passed in any repeat)
// and the spread (fewest and most passes in one repeat), overall and by
// kind; failure kinds; and the mean cost of a run.
// What a case cost: the dollars a run added while it ran (a setup runs one case at a time), in total and per model.
function spendDelta(before, after) {
  const costByModel = {};
  for (const [m, now] of Object.entries(after.byModel || {})) {
    const usd = now.usd - (before.byModel?.[m]?.usd || 0);
    if (usd) costByModel[m] = usd;
  }
  return { costUsd: (after.usd || 0) - (before.usd || 0), costByModel };
}

function summarize(results) {
  const repeats = [...new Set(results.map((r) => r.repeat || 1))];
  // Dollars for some rows and what each solved case cost (null, not Infinity, when none solved).
  const money = (rows) => {
    const usd = rows.reduce((a, r) => a + (r.costUsd || 0), 0);
    const solved = rows.filter((r) => r.passed).length;
    return { usd, solved, usdPerSolved: solved ? usd / solved : null };
  };
  const ids = [...new Set(results.map((r) => r.id))];
  const of = (rows) => {
    const cases = [...new Set(rows.map((r) => r.id))];
    const perRepeat = repeats.map((k) => rows.filter((r) => (r.repeat || 1) === k && r.passed).length);
    const anyPass = cases.filter((id) => rows.some((r) => r.id === id && r.passed)).length;
    return {
      cases: cases.length,
      pass1: cases.length ? perRepeat.reduce((a, b) => a + b, 0) / repeats.length / cases.length : 0,
      passK: cases.length ? anyPass / cases.length : 0,
      spread: [Math.min(...perRepeat), Math.max(...perRepeat)],
      ...money(rows),
    };
  };
  const byModelUsd = {};
  for (const r of results) for (const [m, usd] of Object.entries(r.costByModel || {})) byModelUsd[m] = (byModelUsd[m] || 0) + usd;
  const endedBy = {};
  for (const r of results) endedBy[r.ended] = (endedBy[r.ended] || 0) + 1;
  const kinds = [...new Set(results.map((r) => r.kind || ""))].sort();
  const failures = {};
  for (const r of results) if (r.failure) failures[r.failure] = (failures[r.failure] || 0) + 1;
  const mean = (f) => {
    const v = results.map(f).filter((x) => typeof x === "number");
    return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null;
  };
  return {
    repeats: repeats.length,
    cases: ids.length,
    runs: results.length,
    overall: of(results),
    byKind: Object.fromEntries(kinds.map((k) => [k, of(results.filter((r) => (r.kind || "") === k))])),
    failures,
    money: money(results),
    byModelUsd,
    endedBy,
    cost: {
      wallS: mean((r) => r.wallMs / 1000),
      rounds: mean((r) => r.rounds),
      toolCalls: mean((r) => r.toolCalls),
      promptTokens: mean((r) => r.tokens.prompt),
      outTokens: mean((r) => r.tokens.completion),
      peakPrompt: mean((r) => r.tokens.peak),
      tps: mean((r) => r.tokens.tps),
      peakVramMb: mean((r) => r.peakVramMb),
      peakRamPercent: mean((r) => r.peakRamPercent),
    },
  };
}

const pct = (x) => `${Math.round(x * 100)}%`;
const usd = (x) => `$${(x || 0).toFixed(2)}`;

// #1406: Claude's usage limit ends a flash-claude run; the cases left run after it resets.
function claudeLimitStop(caseId, remaining) {
  return `Stopping after ${caseId}: Claude's usage limit is reached. Resume after it resets with: ${remaining.map((id) => `--case ${id}`).join(" ")}`;
}

function writeReport(results, outDir, meta = {}) {
  fs.mkdirSync(outDir, { recursive: true });
  const name = (r) => (meta.repeats > 1 ? `${r.id}-r${r.repeat}` : r.id);
  for (const r of results) if (r.patch) fs.writeFileSync(path.join(outDir, `${name(r)}.diff`), r.patch + "\n");
  for (const r of results) if (r.trace?.length) fs.writeFileSync(path.join(outDir, `${name(r)}.trace.jsonl`), r.trace.map((t) => JSON.stringify(t)).join("\n") + "\n");
  const rows = results.map(({ patch, trace, ...r }) => r);
  const summary = summarize(rows);
  const passed = rows.filter((r) => r.passed).length;
  fs.writeFileSync(path.join(outDir, "report.json"), JSON.stringify({ ...meta, passed, total: rows.length, summary, results: rows }, null, 2));
  const tok = (t) => (t.prompt || t.completion ? `${t.prompt} / ${t.completion} / ${t.peak}` : "n/a");
  const o = summary.overall;
  const c = summary.cost;
  const md = [
    `# Self-work benchmark${meta.label ? `: ${meta.label}` : ""}`,
    "",
    `${meta.model ? `Model: ${meta.model}. ` : ""}${meta.context ? `Context: ${meta.context}. ` : ""}${meta.attempts > 1 ? `Best of ${meta.attempts} attempts. ` : ""}${meta.roundScale > 1 ? `Round budgets x${meta.roundScale}. ` : ""}${summary.cases} cases x ${summary.repeats} repeat(s).`,
    "",
    `**pass@1 ${pct(o.pass1)}, pass@${summary.repeats} ${pct(o.passK)}**, passes per repeat ${o.spread[0]}-${o.spread[1]} of ${o.cases}. ${passed}/${rows.length} runs passed.`,
    "",
    "| Kind | Cases | pass@1 | pass@k | Spread | Cost | $ per solved |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...Object.entries(summary.byKind).map(([k, v]) => `| ${k || "-"} | ${v.cases} | ${pct(v.pass1)} | ${pct(v.passK)} | ${v.spread[0]}-${v.spread[1]} | ${usd(v.usd)} | ${v.usdPerSolved == null ? "-" : usd(v.usdPerSolved)} |`),
    "",
    ...(rows.some((r) => typeof r.costUsd === "number")
      ? [`Cost: ${usd(summary.money.usd)} in all, ${summary.money.usdPerSolved == null ? "nothing solved" : `${usd(summary.money.usdPerSolved)} per solved case`} (${summary.money.solved} solved). By model: ${Object.entries(summary.byModelUsd).map(([m, v]) => `${m} ${usd(v)}`).join(", ") || "none"}.`, ""]
      : []),
    // #1406: Claude Code runs on her subscription: counted in tokens, never in dollars.
    ...(rows.some((r) => r.claude)
      ? [`Claude Code: ${rows.filter((r) => r.claude).length} handoff${rows.filter((r) => r.claude).length === 1 ? "" : "s"}, ${rows.filter((r) => r.claude && r.passed).length} passed, ${rows.reduce((n, r) => n + (r.claude?.tokens || 0), 0)} tokens on the subscription${rows.some((r) => r.claude?.usageLimit) ? ", stopped at a usage limit" : ""}.`, ""]
      : []),
    `Ended by: ${Object.entries(summary.endedBy).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}.`,
    "",
    `Failures: ${Object.entries(summary.failures).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}.`,
    "",
    `Mean cost of a run: ${c.wallS}s, ${c.rounds} rounds, ${c.toolCalls} tool calls, ${c.promptTokens} prompt / ${c.outTokens} out tokens, peak prompt ${c.peakPrompt}, ${c.tps ?? "n/a"} tokens/s, peak VRAM ${c.peakVramMb ?? "n/a"} MB, peak RAM ${c.peakRamPercent ?? "n/a"}%.`,
    "",
    "| Case | Kind | Run | Hidden test | Ended | Failure | Rounds | Tool calls (errors) | Wall | Tokens (prompt / out / peak) | Calls in text | Diff (+/-, files) | Outside the fix's files |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      (r) =>
        `| ${r.id} | ${r.kind || "-"} | ${r.repeat || 1} | ${r.passed ? "pass" : "fail"} | ${r.ended} | ${r.failure || "-"} | ${r.rounds} | ${r.toolCalls} (${r.toolErrors}) | ${Math.round(r.wallMs / 1000)}s${r.estimateMs ? ` (est ${r.estimateMs / 60000}m${r.overEstimate ? ", over" : ""})` : ""} | ${tok(r.tokens)} | ${r.tokens.textCalls ?? 0} | +${r.diff.added}/-${r.diff.removed}, ${r.diff.files.length} | ${r.outside.length ? r.outside.join(", ") : "no"} |`,
    ),
    "",
  ].join("\n");
  fs.writeFileSync(path.join(outDir, "report.md"), md);
  return md;
}

function benchEnv(repoRoot) {
  const { parseEnv } = require("node:util");
  const envFile = path.join(repoRoot, "node-bot", ".env");
  return { ...process.env, ...(fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, "utf8")) : {}) };
}

// What a run has spent: flat totals plus a split by model (a setup can use two). usd is the caller's price for these tokens.
const SPEND_KEYS = ["cacheHit", "cacheMiss", "output", "reasoning"];
function addSpend(spend, model, tokens, usd) {
  const own = ((spend.byModel ||= {})[model] ||= { usd: 0, cacheHit: 0, cacheMiss: 0, output: 0, reasoning: 0 });
  for (const k of SPEND_KEYS) {
    const n = tokens[k] || 0;
    spend[k] = (spend[k] || 0) + n;
    own[k] += n;
  }
  spend.usd = (spend.usd || 0) + usd;
  own.usd += usd;
}

// Each setup's worktrees get their own folder prefix (it must still start with "bench-" for benchTestGate), so setups
// running side by side never share a folder for the same case.
function worktreePrefix(setup) {
  const name = String(setup || "").replace(/\W+/g, "-").replace(/^-+|-+$/g, "");
  return name ? `bench-${name}-` : "bench-";
}

// What the orchestrator is told in the setup where it designs and a worker edits.
const ORCHESTRATOR_NOTE = "You design the change and a worker makes it: you can read, search, plan and run tests, but you cannot edit. Work out the approach, then hand each piece to the worker with self_work__delegate and a brief that names the files, exactly what to change in each, and the tests that must pass. Check what comes back (run the tests yourself), delegate fixes, and finish only when the change is complete.";

// The window her loop works to on a remote model: DeepSeek's documented 1M (v4-pro and flash), with replies up to
// 128K tokens (their maximum is 384K).
const REMOTE_CONTEXT = 1000000;
const REMOTE_MAX_TOKENS = 131072;
async function requestReviewer(settings, reviewer, prompt, maxTokens) {
  const privacy = require("../utils/cloud-privacy-proxy").createCloudPrivacyProxy(settings.baseUrl, settings);
  const resp = await globalThis.fetch(`${String(settings.baseUrl).replace(/\/+$/, "")}/chat/completions`, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json", Authorization: `Bearer ${settings.apiKey}` },
    body: JSON.stringify(privacy.protect({ model: reviewer, messages: [{ role: "user", content: prompt }], max_tokens: maxTokens || 800, thinking: { type: "disabled" } })),
  });
  if (!resp.ok) return null;
  return privacy.response(await resp.json());
}

// #1406/#1411: her loop on a DeepSeek model, with her local reviewer (the
// bench's own llama-server) and the key from Settings. spend adds up this
// run's tokens and dollars; API spending gets each reply too (use: bench).
function remoteModel(repoRoot, tokens, spend, { model, thinking }, local = {}) {
  const { createModelSettingsStore } = require("../model-settings-store");
  const settings = createModelSettingsStore({ dataDir: path.join(repoRoot, "node-bot", "data") }).getEscalationSettings();
  if (!settings.apiKey) throw new Error("there's no DeepSeek key in Settings");
  const ledger = createApiSpending({ file: path.join(process.env.MANA_ACP_MEMORY_DIR || path.join(repoRoot, "node-bot", "data", "acp-memory"), "api-spending.json") });
  const base = realModel(repoRoot, tokens, local);
  const loopFor = (m) => base.runtime.remoteToolReply({ baseUrl: settings.baseUrl, apiKey: settings.apiKey, model: m, thinking, contextSize: REMOTE_CONTEXT, maxTokens: REMOTE_MAX_TOKENS, retries: 12,
    onResponse: (json) => {
      const t = tokensOf(json?.usage || {});
      addSpend(spend, m, t, costOf(m, t, isPeak()) || 0);
      ledger.record({ model: m, use: "bench", usage: json?.usage || {} });
    },
    ...(local.helperModel ? { helperModel: local.helperModel, onHelperResponse: (json) => {
      const t = tokensOf(json?.usage || {});
      addSpend(spend, local.helperModel, t, costOf(local.helperModel, t, isPeak()) || 0);
      ledger.record({ model: local.helperModel, use: "bench", usage: json?.usage || {} });
    } } : {}) });
  // --orchestrate: the orchestrator's loop (no edit tool, a delegate tool) and a worker's, each priced as its own model.
  const worker = local.orchestrate ? local.worker || "deepseek-flash" : null;
  const loop = local.orchestrate
    ? require("./orchestrate").orchestrate({
        orchestratorLoop: loopFor(local.orchestrate),
        workerLoop: loopFor(worker),
        onDelegate: (d) => console.log(`[bench delegate] ${d.status}: ${d.files.join(", ") || "no files"} -- ${d.brief.slice(0, 120).replace(/\s+/g, " ")}`),
      })
    : loopFor(model);
  const setupLabel = local.orchestrate ? `${local.orchestrate} orchestrating ${worker}` : model;
  const orchestrated = Boolean(local.orchestrate);
  // The report's context-overflow check measures a run against the window its loop worked to: the remote model's,
  // not the local reviewer's (--context only sizes that one).
  // --reviewer <model>: that model reviews her edits through the same API (no thinking, short replies), and the bench
  // loads no local model. Its tokens and dollars count in the run's spend.
  const reviewer = local.reviewer;
  if (reviewer) {
    const { refuteEdit } = require("../ai/adversarial-verifier");
    const review = async (prompt, maxTokens) => {
      const json = await requestReviewer(settings, reviewer, prompt, maxTokens);
      if (!json) return null;
      const t = tokensOf(json?.usage || {});
      addSpend(spend, reviewer, t, costOf(reviewer, t, isPeak()) || 0);
      ledger.record({ model: reviewer, use: "bench", usage: json?.usage || {} });
      return json?.choices?.[0]?.message?.content ?? null;
    };
    const env = benchEnv(repoRoot);
    return { ...base, model: `${setupLabel} (thinking ${thinking ? "on" : "off"}; reviewer: ${reviewer})`, orchestrated, runLoop: loop, contextSize: async () => REMOTE_CONTEXT, start: async () => {}, reviewEdit: (proposal) => refuteEdit({ ...proposal, runLocalReply: review, env }) };
  }
  return { ...base, model: `${setupLabel} (thinking ${thinking ? "on" : "off"}; reviewer: ${base.model})`, orchestrated, runLoop: loop, contextSize: async () => REMOTE_CONTEXT };
}

// Her chat model in a llama-server of the bench's own, from node-bot/.env.
// Tokens come from each reply's usage; a reply whose tool call stayed in
// its text (no tool_calls) is counted too.
// #1221: --model swaps the chat model (another GGUF on disk), and
// --context sets the server's context and asks her runs for the same.
// #1221: --server-args starts the bench's llama-server itself with those
// extra flags (a MoE model with its experts in RAM: "-ngl 99 --n-cpu-moe
// 20"); the runtime then adopts it as the server for that model.
// #1381: a fixed sampling seed on a chat completion request (llama-server
// takes "seed" per request), unless the caller already set one.
function withSeed(url, init, seed) {
  if (!Number.isInteger(seed) || !/\/chat\/completions$/.test(url) || typeof init?.body !== "string") return init;
  try {
    const body = JSON.parse(init.body);
    return body.seed === undefined ? { ...init, body: JSON.stringify({ ...body, seed }) } : init;
  } catch {
    return init;
  }
}

function realModel(repoRoot, tokens, { model, context, serverArgs, adopt, seed } = {}) {
  const { createLlamaServerRuntime } = require("../ai/llama-server-runtime");
  const { refuteEdit } = require("../ai/adversarial-verifier");
  const env = benchEnv(repoRoot);
  env.LLAMA_SERVER_PORT = BENCH_LLAMA_PORT;
  // Text only: no vision projector taking VRAM, and no host-RAM prompt
  // cache (one conversation at a time reuses its slot's KV cache anyway).
  delete env.LLAMA_VISION_MODEL;
  delete env.LLAMA_VISION_MMPROJ;
  env.LLAMA_CACHE_RAM = "0";
  if (model) env.LLAMA_MODEL = model;
  if (context) {
    env.LLAMA_CONTEXT = String(context);
    process.env.MANA_SELF_WORK_LLAMA_CONTEXT = String(context);
  }
  const fetch = async (url, init) => {
    const resp = await globalThis.fetch(url, withSeed(url, init, seed));
    if (resp.ok && /\/chat\/completions$/.test(url)) {
      const json = await resp.clone().json().catch(() => null);
      const prompt = Number(json?.usage?.prompt_tokens) || 0;
      tokens.prompt += prompt;
      tokens.completion += Number(json?.usage?.completion_tokens) || 0;
      tokens.peak = Math.max(tokens.peak, prompt);
      // Generation speed, from llama-server's timings.
      tokens.genN = (tokens.genN || 0) + (Number(json?.timings?.predicted_n) || 0);
      tokens.genMs = (tokens.genMs || 0) + (Number(json?.timings?.predicted_ms) || 0);
      const message = json?.choices?.[0]?.message;
      if (message && !message.tool_calls?.length && /<function=|<tool_call>|"arguments"\s*:/.test(message.content || "")) {
        tokens.textCalls += 1;
      }
    }
    return resp;
  };
  // With --server-args the bench owns the server: the runtime may only
  // adopt it, never start one of its own (the model with default flags).
  const refuse = () => {
    throw new Error("the bench's own llama-server isn't running");
  };
  // Its VRAM check would only see the bench's own server holding the card.
  // #1381: `adopt` uses a server another process of the bench started.
  if (serverArgs || adopt) env.LLAMA_SERVER_VRAM_GUARD = "0";
  const runtime = createLlamaServerRuntime({ env, threads: env.LLAMA_THREADS, fetch, ...(serverArgs || adopt ? { spawn: refuse } : {}) });
  let server = null;
  // A server the bench starts itself (a model whose experts sit in RAM)
  // is killed the moment RAM passes the bench's limit; the run then stops.
  const watch = { aborted: null, timer: null };
  async function start() {
    if (!serverArgs) return;
    watch.timer = setInterval(() => {
      const ram = systemRamPercent();
      if (ram > BENCH_MAX_RAM_PERCENT && running(server)) {
        watch.aborted = `RAM reached ${ram}%, so the bench stopped its llama-server`;
        console.log(watch.aborted);
        server.kill();
      }
    }, 250);
    const { spawn } = require("node:child_process");
    const args = ["-m", runtime.findLlamaModel("default"), "--host", "127.0.0.1", "--port", BENCH_LLAMA_PORT, "-c", String(context || env.LLAMA_CONTEXT || 16384)];
    args.push("--no-webui", "--cache-ram", "0", "-t", String(env.LLAMA_THREADS || 4), ...serverArgs.split(/[\s,]+/).filter(Boolean));
    console.log(`Starting the bench's llama-server: ${args.join(" ")}`);
    server = spawn(runtime.findLlamaServerBin(), args, { windowsHide: true, stdio: "ignore" });
    await waitUp(server, () => globalThis.fetch(`http://127.0.0.1:${BENCH_LLAMA_PORT}/health`).then((r) => r.ok, () => false));
  }
  return {
    start,
    model: path.basename(runtime.findLlamaModel("default") || env.LLAMA_MODEL || "?"),
    runtime,
    runLoop: (...args) => runtime.runToolAwareReply(...args),
    reviewEdit: (proposal) => refuteEdit({ ...proposal, runLocalReply: runtime.runLocalReplyIfSafelyLoaded, env }),
    contextSize: () => runtime.getContextSize(),
    aborted: () => watch.aborted,
    async stop() {
      clearInterval(watch.timer);
      await runtime.stop();
      // Wait for it to exit: a reload right after would otherwise race the
      // old server for the port (or get its /health answer).
      if (running(server)) {
        const exited = require("node:events").once(server, "exit");
        server.kill();
        await exited;
      }
    },
  };
}

// A child killed by a signal keeps exitCode null and gets a signalCode.
function running(child) {
  return Boolean(child) && child.exitCode === null && child.signalCode === null;
}

// Polls /health until the server answers; stops as soon as it has exited.
async function waitUp(server, healthy, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) {
  for (let waited = 0; waited < 600; waited += 2) {
    if (await healthy()) return;
    if (!running(server)) throw new Error(`the bench's llama-server exited (${server.exitCode ?? server.signalCode})`);
    await sleep(2000);
  }
  throw new Error("the bench's llama-server didn't come up in 10 minutes");
}

// #1278: wait out a game, a RAM spike or her chat model for up to 20
// minutes, with the bench's model unloaded meanwhile so the game gets the
// VRAM back; it's loaded again once the case can start (without
// --server-args the runtime reloads it on the case's first request).
// Returns why the case still can't start, or null.
async function waitOut(c, gate, model, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), { forever = false } = {}) {
  let why = await blocker(gate);
  if (!why) return null;
  await model.stop();
  // #1467: a game is waited out however long it lasts (a match runs past
  // 20 minutes); RAM and her chat model still stop the run after 20.
  for (let waited = 0; why && (waited < 20 || why === GAMING || forever); waited += 1) {
    console.log(`Waiting before ${c.id}: ${why}.`);
    await sleep(60000);
    why = await blocker(gate);
  }
  if (!why) await model.start();
  return why;
}

async function main(argv) {
  try {
    os.setPriority(0, 10);
  } catch {}
  const opt = (name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));
  // The main checkout (its .env, packages and data), even when this runs
  // from a worktree; bench worktrees go beside self-work's own.
  const repoRoot = path.dirname(git(__dirname, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const worktreesDir = path.join(path.dirname(repoRoot), "Mana-worktrees");
  const wanted = opt("--case");
  const kinds = opt("--kind");
  const cases = loadCases(opt("--cases")[0] || CASES_DIR).filter((c) => (!wanted.length || wanted.includes(c.id)) && (!kinds.length || kinds.includes(c.kind)));
  if (!cases.length) throw new Error("no such case");
  const label = opt("--label")[0] || new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = opt("--out")[0] || path.join(RESULTS_DIR, label.replace(/[^\w.-]+/g, "-"));
  const repeats = Math.max(1, Number(opt("--repeat")[0]) || 1);
  const attempts = Math.max(1, Number(opt("--attempts")[0]) || 1);
  const roundScale = Number(opt("--round-scale")[0]) || 1;
  const setup = opt("--setup")[0];
  const noRoundCap = process.argv.includes("--no-round-cap");
  const noTimeLimit = process.argv.includes("--no-time-limit");
  const noRamPause = process.argv.includes("--no-ram-pause");
  const ignorePeakHours = process.argv.includes("--ignore-peak-hours");
  const timeByEstimate = process.argv.includes("--time-by-estimate");
  const timeWarnOnly = process.argv.includes("--time-warn-only");
  // The cap is per attempt.
  const maxMs = noTimeLimit ? Infinity : (Number(opt("--max-minutes")[0]) || 10) * 60 * 1000;
  const config = { model: opt("--model")[0], context: Number(opt("--context")[0]) || undefined, serverArgs: opt("--server-args")[0], orchestrate: opt("--orchestrate")[0], worker: opt("--worker")[0], helperModel: opt("--helper-model")[0], reviewer: opt("--reviewer")[0] || opt("--helper-model")[0] };
  const remote = opt("--remote")[0] || opt("--orchestrate")[0];
  const thinking = opt("--thinking")[0] !== "off";
  const spend = {};
  const maxUsd = Number(opt("--max-usd")[0]) || 0;
  // #1406: flash-claude: Flash first, then Claude Code in the same worktree.
  const claude = setup === "flash-claude";
  const claudeModel = benchEnv(repoRoot).MANA_CLAUDE_CODE_MODEL || "sonnet";
  const approvalGate = benchTestGate(worktreesDir, { claude });
  // Her loop and her reviewer both on the API: nothing of the bench's takes the GPU, so a game or her chat model being up is no reason to wait.
  const noLocalModel = Boolean(remote && config.reviewer && config.helperModel);
  const ignoreRamPause = Boolean(remote && noRamPause);
  const gate = {
    isGaming: () => !noLocalModel && isGamingNow(repoRoot),
    ramPercent: ignoreRamPause ? () => 0 : systemRamPercent,
    backendModelUp: () => noLocalModel ? Promise.resolve(false) :
      fetch(`http://127.0.0.1:${BACKEND_LLAMA_PORT}/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false),
  };

  // #1467: the harness and the cases, before any GPU time.
  const pre = require("./preflight");
  const problems = [pre.copySourcesProblem(repoRoot), pre.helperProblem()];
  if (config.model && !fs.existsSync(config.model)) problems.push(`no model file at ${config.model}`);
  if (claude && remote !== "deepseek-flash") problems.push("--setup flash-claude needs --remote deepseek-flash");
  if (claude) problems.push(await require("../ai/claude-code-runner").claudeCodeAvailable());
  if (!problems.some(Boolean)) {
    const preflightName = setup ? `bench-preflight-${worktreePrefix(setup).slice(6, -1)}` : `bench-preflight-${process.pid}`;
    const wt = path.join(worktreesDir, preflightName);
    makeWorktree(repoRoot, wt, cases[0].base);
    try {
      problems.push(await pre.sandboxProblem(wt));
    } finally {
      removeWorktree(repoRoot, wt);
    }
  }
  if (problems.some(Boolean)) throw new Error(`The bench's preflight failed:\n- ${problems.filter(Boolean).join("\n- ")}`);

  if (argv.includes("--verify")) {
    for (const c of cases) {
      const why = await blocker(gate);
      if (why) throw new Error(`not verifying ${c.id}: ${why}`);
      console.log(JSON.stringify(verifyCase(c, { repoRoot, worktreesDir, verifyPrefix: `bench-verify-${setup || process.pid}-` })));
    }
    return;
  }

  // A case the oracle showed can't pass without changing her guardrails says so in its "guarded" (a fix that
  // also touches one, but passes without it, stays in).
  const guarded = (c) => (c.guarded ? `it needs a change to ${c.guarded}, one of her guardrails, which only a PR I approve may change` : null);
  const verifyPrefix = `bench-verify-${setup || process.pid}-`;
  const { sound, skipped } = await pre.soundCases(cases, (c) => verifyCase(c, { repoRoot, worktreesDir, verifyPrefix }), { guarded });
  for (const s of skipped) console.log(`Leaving out ${s.id}: ${s.why}.`);
  if (!sound.length) throw new Error("no sound cases to run");
  if (argv.includes("--check")) {
    console.log(`Preflight passed: ${sound.length} sound case(s), ${skipped.length} left out.`);
    return;
  }

  const tokens = { prompt: 0, completion: 0, peak: 0, textCalls: 0 };
  // #1467: --oracle replays each case's merged fix through her tools: a case it can't pass is the harness's or the case's fault.
  const oracle = argv.includes("--oracle");
  const model = oracle ? require("./oracle").oracleModel(repoRoot) : remote ? remoteModel(repoRoot, tokens, spend, { model: remote, thinking }, config) : realModel(repoRoot, tokens, config);
  if (!remote && !oracle) {
    const bad = pre.serverArgsProblem(config.serverArgs, model.runtime.findLlamaServerBin());
    if (bad) throw new Error(`The bench's preflight failed: ${bad}`);
  }
  const meta = { model: model.model, context: config.context, serverArgs: config.serverArgs, label, repeats, attempts, roundScale, noRoundCap, noTimeLimit, noRamPause: ignoreRamPause, ignorePeakHours, timeByEstimate, maxMinutes: Number.isFinite(maxMs) ? maxMs / 60000 : null, skipped, ...(remote ? { spend } : {}) };
  const results = [];
  const runs = [];
  for (let repeat = 1; repeat <= repeats; repeat += 1) for (const c of sound) runs.push({ c, repeat });
  try {
    await model.start();
    const noCall = oracle ? null : await pre.toolCallProblem(model.runLoop);
    if (noCall) throw new Error(`The bench's preflight failed: ${noCall}`);
    let harnessStreak = 0;
    for (const { c, repeat } of runs) {
      // A run a game or RAM paused isn't her result: wait it out, run it again.
      const spendBefore = JSON.parse(JSON.stringify(spend));
      let result = null;
      let why = null;
      // DeepSeek bills double at peak hours: a case waits for off-peak instead of starting in them or within 30 minutes of them.
      for (let said = false; remote && !ignorePeakHours && minutesToPeak() < PEAK_HOLD_MINUTES; said = true) {
        if (!said) console.log(`Peak hours (or under ${PEAK_HOLD_MINUTES} minutes away): waiting for off-peak before ${c.id}.`);
        await new Promise((resolve) => setTimeout(resolve, 5 * 60 * 1000));
      }
      for (let tries = 0; tries < 3 && !result; tries += 1) {
        why = await waitOut(c, gate, model, undefined, { forever: noLocalModel });
        if (why) break;
        result = await runCase(c, { repoRoot, worktreesDir, ...gate, ...model, tokens, repeat, sample: sampleMachine, maxMs, attempts, roundScale, noRoundCap, timeByEstimate, timeWarnOnly, approvalGate, prefix: oracle ? "bench-oracle-" : worktreePrefix(setup), ...(claude ? { claude, claudeModel, claudeRunner: (wt) => require("../ai/claude-code-runner").createClaudeCodeRunner({ worktree: wt, model: claudeModel }) } : {}) });
        if (result.ended === "paused") {
          console.log(`${c.id} was paused; running it again.`);
          result = null;
        }
      }
      if (!result) {
        console.log(`Stopping before ${c.id}: ${why || "it was paused three times"}.`);
        break;
      }
      if (model.aborted()) {
        console.log(`Stopping at ${c.id}: ${model.aborted()}.`);
        break;
      }
      // No room for the model (the backend's chat model is loaded, say):
      // not her result, so the run stops here instead of scoring it.
      if (/refusing to load/.test(result.error || "")) {
        console.log(`Stopping at ${c.id}: ${result.error}`);
        break;
      }
      if (remote) Object.assign(result, spendDelta(spendBefore, spend));
      results.push(result);
      writeReport(results, outDir, meta);
      if (result.claude?.usageLimit) {
        console.log(claudeLimitStop(c.id, [...new Set(runs.slice(runs.findIndex((r) => r.c === c && r.repeat === repeat)).map((r) => r.c.id))]));
        break;
      }
      if (maxUsd && spend.usd >= maxUsd) {
        console.log(`Stopping after ${c.id}: $${spend.usd.toFixed(2)} spent, the cap is $${maxUsd}.`);
        break;
      }
      // The harness failing one case (not the model) doesn't end an unattended run; three in a row means it's broken.
      harnessStreak = result.harnessErrors.length ? harnessStreak + 1 : 0;
      if (result.harnessErrors.length && (!noLocalModel || harnessStreak >= 3)) {
        console.log(`Stopping at ${c.id}: the harness failed her, not the model: ${result.harnessErrors[0]}`);
        break;
      }
    }
  } finally {
    await model.stop();
  }
  console.log(writeReport(results, outDir, meta).split("\n").slice(0, 14).join("\n"));
  console.log(`Report: ${outDir}`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}

module.exports = {
  requestReviewer, withSeed,
  claudeLimitStop, spendDelta, addSpend, worktreePrefix, caseEstimateMs, HARNESS_ERROR, hiddenTestGuard, benchTestGate, loadCases, runCase, verifyCase, writeReport, summarize, failureKind, makeWorktree, removeWorktree, waitOut, waitUp, realModel, remoteModel, blocker, isGamingNow, benchEnv };
