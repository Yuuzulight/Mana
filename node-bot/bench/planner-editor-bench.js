const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { runExperiment } = require("../tools/planner-editor-split-experiment");

const MAX_CONTEXT_BYTES = 120000;
const MODEL_TIMEOUT_MS = 180000;
const USAGE = `Usage: node bench/planner-editor-bench.js --case <id> [--case <id> ...] [--repeat <count>]
  --check                       Check case commits and source context without asking models
  --coder-url <loopback URL>    OpenAI-compatible coder base URL ending in /v1
  --coder-model <name>          Coder used in both arms
  --planner-url <loopback URL>  OpenAI-compatible planner base URL ending in /v1
  --planner-model <name>        Planner used only in the split arm`;

function git(cwd, args, input) {
  return execFileSync("git", args, {
    cwd, input, encoding: "utf8", windowsHide: true, maxBuffer: 4 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function makeLocalModel(baseUrl, model, fetchImpl = fetch) {
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error("Provide an OpenAI-compatible loopback /v1 URL."); }
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || !/^\/v1\/?$/.test(url.pathname)) {
    throw new Error("Model URL must be http://127.0.0.1:<port>/v1 or http://[::1]:<port>/v1.");
  }
  if (!model?.trim()) throw new Error("Name the local model for each arm.");
  url.pathname = "/v1/chat/completions";
  return async (prompt) => {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
      body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0, max_tokens: 2500 }),
    });
    if (!response.ok) throw new Error(`Local model "${model}" returned HTTP ${response.status}.`);
    const completion = await response.json();
    const text = completion.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) throw new Error(`Local model "${model}" returned an empty answer.`);
    return text;
  };
}

function prepareCase(repoRoot, testCase) {
  if (!/^[a-f0-9]{40}$/.test(testCase.base ?? "") || !testCase.fix || testCase.mutation) {
    throw new Error(`${testCase.id} needs a fixed historical self-work case with an available base commit.`);
  }
  const hidden = new Set(testCase.hiddenTests ?? []);
  const files = [...new Set(testCase.fixFiles ?? [])].filter(filename => !hidden.has(filename));
  if (files.length === 0 || files.some(filename =>
    !/^[\w./-]+$/.test(filename) || filename.startsWith("/") || filename.split("/").includes("..")
  )) throw new Error(`${testCase.id} has no safe set of source files to show both arms.`);
  try {
    git(repoRoot, ["cat-file", "-e", `${testCase.base}^{commit}`]);
  } catch {
    throw new Error(`${testCase.id}: missing base commit ${testCase.base}. Run the comparison from a checkout with that history.`);
  }
  const context = JSON.stringify(files.map(filename => {
    try {
      return { file: filename, source: git(repoRoot, ["show", `${testCase.base}:${filename}`]) };
    } catch {
      throw new Error(`${testCase.id}: ${filename} is missing at the base. Choose a case whose source files already exist.`);
    }
  }));
  if (Buffer.byteLength(context) > MAX_CONTEXT_BYTES) throw new Error(`${testCase.id}: source context exceeds ${MAX_CONTEXT_BYTES} bytes.`);
  return {
    id: testCase.id, task: [testCase.title, testCase.body].filter(Boolean).join("\n\n"),
    base: testCase.base, files, context,
  };
}

function checkPatch(worktree, files, diff) {
  if (typeof diff !== "string" || !diff.trim()) return { applies: false, error: "Empty diff." };
  try {
    const statistics = git(worktree, ["apply", "--numstat", "-z", "-"], diff);
    const paths = statistics.split("\0").filter(Boolean).map(line => line.split("\t").slice(2).join("\t"));
    if (!paths.length || paths.some(filename => !files.includes(filename))) {
      return { applies: false, error: "Diff changes files outside the supplied case context." };
    }
    git(worktree, ["apply", "--check", "--index", "-"], diff);
    const patchId = git(worktree, ["patch-id", "--stable"], diff).split(/\s/, 1)[0] || null;
    return { applies: true, error: null, patchId };
  } catch (error) {
    return { applies: false, error: String(error.stderr || error.message).trim() };
  }
}

async function benchmark(repoRoot, cases, options) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mana-planner-editor-"));
  const worktrees = new Map();
  try {
    for (const [index, testCase] of cases.entries()) {
      const worktree = path.join(directory, `case-${index}`);
      git(repoRoot, ["worktree", "add", "--detach", "--quiet", worktree, testCase.base]);
      worktrees.set(testCase.id, worktree);
    }
    return await runExperiment(cases, {
      ...options, checkDiff: (diff, testCase) => checkPatch(worktrees.get(testCase.id), testCase.files, diff),
    });
  } finally {
    for (const worktree of worktrees.values()) git(repoRoot, ["worktree", "remove", "--force", worktree]);
    fs.rmdirSync(directory);
  }
}

async function main(args, repoRoot = path.resolve(__dirname, "../..")) {
  const { values } = parseArgs({ args, options: {
    case: { type: "string", multiple: true }, repeat: { type: "string", default: "2" },
    check: { type: "boolean" }, help: { type: "boolean" },
    "coder-url": { type: "string" }, "coder-model": { type: "string" },
    "planner-url": { type: "string" }, "planner-model": { type: "string" },
  } });
  if (values.help) return USAGE;
  if (!values.case?.length) throw new Error(`Choose at least one fixed self-work case.\n${USAGE}`);
  const repeat = Number(values.repeat);
  if (!Number.isInteger(repeat) || repeat < 2 || repeat > 20) throw new Error("--repeat must be between 2 and 20.");
  const { loadCases } = require("./self-work-bench");
  const byId = new Map(loadCases().map(testCase => [testCase.id, testCase]));
  const cases = [...new Set(values.case)].map(id => {
    const testCase = byId.get(id);
    if (!testCase) throw new Error(`Unknown self-work case: ${id}`);
    return prepareCase(repoRoot, testCase);
  });
  const inputs = cases.map(({ id, base, files }) => ({ id, base, files }));
  if (values.check) return { cases: inputs, repeat };
  const callCoderModel = makeLocalModel(values["coder-url"], values["coder-model"]);
  const callQualityModel = makeLocalModel(values["planner-url"], values["planner-model"]);
  return {
    coder: values["coder-model"], planner: values["planner-model"], cases: inputs, repeat,
    ...await benchmark(repoRoot, cases, { repeat, callCoderModel, callQualityModel }),
  };
}

if (require.main === module) {
  main(process.argv.slice(2)).then(result => {
    console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { makeLocalModel, prepareCase, checkPatch, benchmark };
