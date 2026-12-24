// Issue #276: a model-callable middle rung between "never touch files"
// (the existing editor hand-off, zed-integration.js's /editors/open) and
// auto-editing live. Reuses zed-integration.js's existing
// createEditProposal wholesale for reading the
// original file and computing the diff -- the only new behavior here is
// writing that diff out to a scratch file and handing its path back,
// instead of ever calling approveEditProposal (which writes the real
// file). node-bot's backend never mutates the user's actual source file
// through this tool.
//
// #787: coding__run_tests runs the workspace's own test command. That
// executes the user's code, so it always asks first (approval gate,
// "coding-run-tests"), with a fresh resource-profile approval for every run.
const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const os = require("node:os");
const { isCredentialPath } = require("./tool-policy");
const { protectedPathFor, protectedPathMessage } = require("../protected-paths");
const { formatReviewHeader } = require("./adversarial-verifier");
const { killProcessTree } = require("../utils/kill-process-tree");
const { terminalFeed } = require("../terminal-feed");
const { recommendTestProfile } = require('../tools/test-resource-profile');
const { searchSymbols } = require("../utils/ast-symbol-index");

const CODING_TOOL_PREFIX = "coding__";
const CODING_EDIT_TOOL_NAME = `${CODING_TOOL_PREFIX}propose_edit`;
const CODING_TEST_TOOL_NAME = `${CODING_TOOL_PREFIX}run_tests`;
const CODING_VIEW_TOOL_NAME = `${CODING_TOOL_PREFIX}view_file`;
const CODING_LOCATE_TOOL_NAME = `${CODING_TOOL_PREFIX}locate_symbol`;
const MAX_VIEW_LINES = 250;
const DEFAULT_VIEW_LINES = 120;
const TEST_TIMEOUT_MS = 120000;
const MAX_TEST_OUTPUT_CHARS = 4000;
const testPolicies = new WeakMap();
const TEST_ESTIMATE_SCHEMA = { type: 'object', description: 'Estimate this test workload and explain the recommendation; approved limits are fixed, never arbitrary.', properties: {
  minutes: { type: 'number', exclusiveMinimum: 0 }, memoryMb: { type: 'number', exclusiveMinimum: 0 }, processes: { type: 'number', exclusiveMinimum: 0 }, reason: { type: 'string' },
} };

const TOOL_SCHEMAS = [
  {
    type: "function",
    function: {
      name: CODING_EDIT_TOOL_NAME,
      description:
        "Draft a proposed code change as a review-able diff instead of editing the file -- this never touches the user's real file. Requires an active editor workspace (set via the existing 'open in editor' flow) and a full replacement for the target file's contents. Returns a path to a .diff file the user reviews and applies themselves through their own editor/tooling.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "The file path to change, relative to (or inside) the active workspace.",
          },
          proposedContent: {
            type: "string",
            description: "The full proposed replacement content for the file, not just the changed lines.",
          },
          summary: {
            type: "string",
            description: "A short, one-line summary of what the change does.",
          },
        },
        required: ["path", "proposedContent"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: CODING_TEST_TOOL_NAME,
      description:
        "Run the active workspace's tests and get the exit code and output. Every run requires fresh approval of Mana's 15- or 30-minute resource recommendation. Windows uses AppContainer and a disposable workspace copy; unsupported commands fail without an unrestricted fallback.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description:
              "Optional test file or folder inside the workspace. A test file runs just that file where the runner allows it (npm test, pytest); a folder runs its project's tests. Defaults to the whole workspace.",
          },
          estimate: TEST_ESTIMATE_SCHEMA,
          execution: { type: 'string', enum: ['sandbox', 'unrestricted'], description: 'Default sandbox. After this exact sandboxed command fails, request a separately approved unrestricted rerun; it can access host files and network.' },
        },
      },
    },
  },
];

const graphTools = new Map(["callers", "callees", "blast_radius"].map(mode => ["coding__graph_" + mode, mode]));
const ACI_TOOL_SCHEMAS = [
  ...Array.from(graphTools, ([name, mode]) => ({
    type: "function",
    function: {
      name, description: "Approximate local symbol " + mode + " by exact name (30 results, up to four hops for impact).",
      parameters: { type: "object", properties: { symbol: { type: "string" }, file: { type: "string" } }, required: ["symbol"] },
    },
  })),
  {
    type: "function",
    function: {
      name: CODING_VIEW_TOOL_NAME,
      description: `Read a bounded line window (default ${DEFAULT_VIEW_LINES}, max ${MAX_VIEW_LINES} lines) from a workspace file with 1-based line numbers.`,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path inside the active workspace." },
          startLine: { type: "integer", description: "1-based start line (default 1)." },
          endLine: { type: "integer", description: "1-based end line (inclusive)." },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: CODING_LOCATE_TOOL_NAME,
      description: "Locate JS/TS/C#/Python AST symbols (functions, classes, methods) in the active workspace with 1-based line ranges.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Symbol name or substring." },
        },
        required: ["query"],
      },
    },
  },
];

// Wave 1B #31 SWE-agent ACI: pre-proposal syntax validation for JS/JSON.
function validateSyntaxBeforeProposal(filePath, content) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  const text = String(content ?? "");
  if (ext === ".json") {
    try {
      JSON.parse(text);
      return { ok: true, checked: true };
    } catch (e) {
      return { ok: false, checked: true, error: e.message || "invalid JSON" };
    }
  }
  if ([".js", ".cjs", ".mjs"].includes(ext)) {
    const tmpFile = path.join(os.tmpdir(), `mana-syntax-${process.pid}-${Date.now()}${ext}`);
    try {
      fs.writeFileSync(tmpFile, text, "utf8");
      execFileSync(process.execPath, ["--check", tmpFile], { encoding: "utf8", timeout: 10000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      return { ok: true, checked: true };
    } catch (e) {
      return { ok: false, checked: true, error: String(e.stderr || e.message || "syntax error").trim().slice(0, 400) };
    } finally {
      try { fs.rmSync(tmpFile, { force: true }); } catch {}
    }
  }
  return { ok: true, checked: false };
}

function applyTargetedEdits(originalContent, edits) {
  let next = String(originalContent ?? "");
  for (const edit of edits) {
    const oldText = String(edit?.oldText ?? "");
    const newText = String(edit?.newText ?? "");
    if (!oldText) throw new Error("each targeted edit requires non-empty oldText");
    const first = next.indexOf(oldText);
    if (first < 0) throw new Error(`oldText not found in file: ${oldText.slice(0, 80)}`);
    if (next.indexOf(oldText, first + 1) >= 0) throw new Error(`oldText matched multiple times: ${oldText.slice(0, 80)}`);
    next = next.slice(0, first) + newText + next.slice(first + oldText.length);
  }
  return next;
}

function isCodingToolName(name) {
  return typeof name === "string" && name.startsWith(CODING_TOOL_PREFIX);
}

// #787: the test command for a folder, from what's in it.
// MANA_CODING_TEST_COMMAND overrides detection.
function detectTestCommand(dir, { env = process.env, fsImpl = fs } = {}) {
  if (env.MANA_CODING_TEST_COMMAND) return env.MANA_CODING_TEST_COMMAND;
  const files = fsImpl.readdirSync(dir);
  const read = (name) => {
    try {
      return String(fsImpl.readFileSync(path.join(dir, name), "utf8"));
    } catch (e) {
      return "";
    }
  };
  if (files.includes("package.json")) {
    let test = "";
    try {
      test = JSON.parse(read("package.json")).scripts?.test || "";
    } catch (e) {}
    if (test && !/no test specified/.test(test)) return "npm test";
  }
  if (files.some((f) => /\.(sln|csproj|fsproj)$/i.test(f))) return "dotnet test";
  if (files.some((f) => /^(pytest\.ini|conftest\.py)$/i.test(f)) || /\[tool\.pytest/.test(read("pyproject.toml"))) {
    return "python -m pytest -q";
  }
  if (files.some((f) => /^test.*\.py$/i.test(f))) return "python -m unittest discover -v";
  return null;
}

// Runs a test command in cwd. The output keeps its tail, where test
// runners put the failures and the summary.
// terminal: how the run shows in the Terminal tool (#1121) -- its source
// and stop path; a chat run's come from the tool loop.
function runTestCommand(
  command,
  cwd,
  { spawnImpl = spawn, killTree = killProcessTree, timeoutMs = TEST_TIMEOUT_MS, terminal = {} } = {},
) {
  return new Promise((resolve) => {
    let output = "";
    let dropped = 0;
    let timedOut = false;
    let settled = false;
    const append = (chunk) => {
      output += String(chunk);
      if (output.length > MAX_TEST_OUTPUT_CHARS) {
        dropped += output.length - MAX_TEST_OUTPUT_CHARS;
        output = output.slice(-MAX_TEST_OUTPUT_CHARS);
      }
    };
    const done = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, timedOut, output: dropped ? `...[${dropped} earlier chars cut]\n${output}` : output });
    };
    const child = spawnImpl(command, { cwd, shell: true, windowsHide: true });
    // Stop in the Terminal tool kills this command's tree, like the timeout.
    terminalFeed.track(child, { source: "chat", command, cwd, kill: () => killTree(child), ...terminal });
    // Settles right after the kill: a tree that never reports 'close' must
    // not hang the reply.
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      if (!child.cleanupRequired) done(null);
    }, timeoutMs);
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (e) => {
      append(e.message || String(e));
      if (!child.cleanupRequired) done(null);
    });
    child.on("close", (code) => done(code));
  });
}

// options.editors: required -- the createEditorIntegrations() instance
// (zed-integration.js) already used by server.js's /editors/* routes.
// options.diffsDir: injectable for tests; same dataDir convention as
// acp-memory-store.js/skills-store.js otherwise.
// options.reviewEdit: optional (proposal) => Promise<review|null>, issue
// #622's adversarial verifier (ai/adversarial-verifier.js's refuteEdit).
// options.approvalGate: without one, coding__run_tests isn't offered.
// options.env / options.runTests: injectable for tests.
function createCodingToolSource(options = {}) {
  const editors = options.editors;
  if (!editors) {
    throw new Error("editors is required");
  }
  const diffsDir =
    options.diffsDir ||
    process.env.MANA_CODING_DIFFS_DIR ||
    path.join(__dirname, "..", "data", "coding-diffs");
  const approvalGate = options.approvalGate || null;
  const env = options.env || process.env;
  let executionPolicy = approvalGate && testPolicies.get(approvalGate);
  if (!executionPolicy) {
    executionPolicy = require('../tools/test-execution-policy').createTestExecutionPolicy();
    if (approvalGate) testPolicies.set(approvalGate, executionPolicy);
  }
  const runTests = options.runTests || (process.platform === 'win32' ? require('../tools/native-execution').runSandboxedTestCommand : runTestCommand);

  if (approvalGate) {
    approvalGate.registerExecutor("coding-run-tests", async ({ command, cwd, workspaceRoot, recommendation, execution, copySources }) => {
      const unrestricted = executionPolicy.unrestricted(command, cwd, workspaceRoot, execution);
      const run = await runTests(command, cwd, { workspaceRoot, unrestricted, copySources, resourceProfile: recommendation?.id, timeoutMs: recommendation?.timeoutMs });
      if (!unrestricted) executionPolicy.record(command, cwd, workspaceRoot, run);
      return JSON.stringify({ status: "ok", command, cwd, execution: unrestricted ? 'unrestricted' : 'sandbox', unrestrictedRetryAvailable: !unrestricted && (run.exitCode !== 0 || run.timedOut), passed: run.exitCode === 0 && !run.timedOut, ...run });
    });
  }

  // #787: both tools need an active editor workspace -- without one they
  // only return errors, which goal mode would spend its rounds on.
  function listToolSchemas() {
    if (!editors.getWorkspace()) return [];
    const base = approvalGate ? TOOL_SCHEMAS : TOOL_SCHEMAS.filter((t) => t.function.name !== CODING_TEST_TOOL_NAME);
    return options.includeAciTools ? [...base, ...ACI_TOOL_SCHEMAS] : base;
  }

  function writeDiffFile(proposal) {
    fs.mkdirSync(diffsDir, { recursive: true });
    const diffPath = path.join(diffsDir, `${proposal.id}.diff`);
    fs.writeFileSync(diffPath, formatReviewHeader(proposal.adversarialReview) + proposal.diff, "utf8");
    return diffPath;
  }

  async function runWorkspaceTests(args) {
    const workspace = editors.getWorkspace();
    if (!workspace || !approvalGate) {
      return JSON.stringify({ status: "error", error: "no active workspace to run tests in" });
    }
    const root = path.resolve(workspace.path);
    const target = path.resolve(root, String(args?.path || "."));
    const rel = path.relative(root, target);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return JSON.stringify({ status: "error", error: "path must be inside the workspace" });
    }
    // The nearest folder, from the target up to the workspace root, with a
    // test command: models ask for "test" or "test/x.test.js", not the root.
    let file = null;
    let cwd = target;
    let command = null;
    try {
      if (fs.statSync(target).isFile()) {
        file = target;
        cwd = path.dirname(target);
      }
      for (;;) {
        command = detectTestCommand(cwd, { env });
        if (command || cwd === root || path.dirname(cwd) === cwd) break;
        cwd = path.dirname(cwd);
      }
    } catch (e) {
      return JSON.stringify({ status: "error", error: `cannot read ${args?.path || "the workspace"}: ${e.message}` });
    }
    if (!command) {
      return JSON.stringify({
        status: "error",
        error: "no test command found (looked for package.json scripts.test, a .sln/.csproj, pytest config, test*.py)",
      });
    }
    // One file, where the runner takes one; the name goes into a shell
    // command line, so only plain path characters.
    if (file && (command === "npm test" || command === "python -m pytest -q")) {
      const name = path.relative(cwd, file).split(path.sep).join("/");
      if (!/^[\w./ -]+$/.test(name)) {
        return JSON.stringify({ status: "error", error: "unsupported characters in the test file name" });
      }
      command = command === "npm test" ? `npm test -- "${name}"` : `${command} "${name}"`;
    }
    const recommendation = recommendTestProfile({ command, estimate: args?.estimate });
    const copySources = require('../tools/native-execution').approvedCopySources();
    let unrestricted;
    try { unrestricted = executionPolicy.unrestricted(command, cwd, root, args?.execution); }
    catch (error) { return JSON.stringify({ status: 'error', error: error.message }); }
    if (recommendation.exceedsAvailableProfiles) return JSON.stringify({ status: 'error', error: 'Estimated tests exceed both available profiles; narrow the tests or ask the user how to proceed', recommendation });
    const outcome = await approvalGate.requestApproval("coding-run-tests", {
      summary: `${unrestricted ? 'UNRESTRICTED rerun: host files and network accessible' : 'Sandboxed tests'}: ${command} (in ${cwd}); recommend ${recommendation.minutes} minutes, ${recommendation.memoryMb} MB, ${recommendation.processes} processes: ${recommendation.reason}`,
      payload: { command, cwd, workspaceRoot: root, recommendation, copySources, execution: unrestricted ? 'unrestricted' : 'sandbox' },
      forceReview: true,
      scanText: command,
      grantKey: `coding-run-tests:${cwd}|${command}`,
      details: { command, cwd, recommendation, copySources, execution: unrestricted ? 'UNRESTRICTED: host files and network accessible; disposable workspace, fixed Job Object limits, cleanup' : process.platform === 'win32' ? 'AppContainer; disposable workspace and dependency copies' : 'Host test runner (Windows AppContainer unavailable)' },
    });
    return outcome.status === "approved" ? outcome.result : JSON.stringify(outcome);
  }

  function viewWorkspaceFile(args) {
    const workspace = editors.getWorkspace();
    if (!workspace) return JSON.stringify({ status: "error", error: "no active workspace" });
    const reqPath = String(args?.path || "");
    if (!reqPath) return JSON.stringify({ status: "error", error: "path is required" });
    if (isCredentialPath(path.basename(reqPath))) {
      return JSON.stringify({ status: "error", error: "refusing to read a credential file" });
    }
    const root = path.resolve(workspace.path);
    const target = path.resolve(root, reqPath);
    const rel = path.relative(root, target);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return JSON.stringify({ status: "error", error: "path must be inside the workspace" });
    }
    try {
      const lines = fs.readFileSync(target, "utf8").split(/\r?\n/);
      const start = Math.max(1, Number(args?.startLine) || 1);
      const requestedEnd = args?.endLine ? Number(args.endLine) : start + DEFAULT_VIEW_LINES - 1;
      const end = Math.min(lines.length, Math.max(start, Math.min(requestedEnd, start + MAX_VIEW_LINES - 1)));
      const numbered = [];
      for (let i = start; i <= end; i += 1) {
        numbered.push(`L${i}: ${lines[i - 1]}`);
      }
      return JSON.stringify({
        status: "ok",
        path: rel.replace(/\\/g, "/"),
        startLine: start,
        endLine: end,
        totalLines: lines.length,
        content: numbered.join("\n"),
      });
    } catch (e) {
      return JSON.stringify({ status: "error", error: e.message || String(e) });
    }
  }

  function locateWorkspaceSymbol(args) {
    const workspace = editors.getWorkspace();
    if (!workspace) return JSON.stringify({ status: "error", error: "no active workspace" });
    const q = String(args?.query || "").trim();
    if (!q) return JSON.stringify({ status: "error", error: "query is required" });
    const symbols = searchSymbols(workspace.path, q, { maxResults: 30 });
    return JSON.stringify({ status: "ok", query: q, symbols });
  }

  async function executeTool(qualifiedName, args) {
    if (graphTools.has(qualifiedName)) {
      const workspace = editors.getWorkspace();
      if (!workspace) return JSON.stringify({ status: "error", error: "no active workspace" });
      let graph;
      try {
        graph = require("../utils/code-graph").createCodeGraph(workspace.path, options.graphCache);
        return JSON.stringify({ status: "ok", ...graph.query(graphTools.get(qualifiedName), args) });
      } catch {
        return JSON.stringify({ status: "error", error: "Invalid graph query or unavailable workspace index" });
      } finally { graph?.close(); }
    }
    if (qualifiedName === CODING_TEST_TOOL_NAME) return runWorkspaceTests(args);
    if (qualifiedName === CODING_VIEW_TOOL_NAME) return viewWorkspaceFile(args);
    if (qualifiedName === CODING_LOCATE_TOOL_NAME) return locateWorkspaceSymbol(args);
    if (qualifiedName !== CODING_EDIT_TOOL_NAME) {
      throw new Error(`unknown coding tool: ${qualifiedName}`);
    }

    // Issue #268's own fix for read_file applies here too: this tool's
    // createEditProposal() call reads whatever file the model names inside
    // the active workspace, a different code path from read_file's
    // allowedRoot/credential check -- without this, a prompt-injected
    // instruction (hiding in a page Mana read, a doc she was asked to
    // summarize) could get a real .env's contents copied into a scratch
    // diff file and reflected back through the tool result.
    if (isCredentialPath(path.basename(String(args?.path || "")))) {
      return JSON.stringify({ status: "error", error: "refusing to read a credential file" });
    }
    // #1000: not even a proposal for one of her own guardrails.
    const workspace = editors.getWorkspace();
    const guardrail = workspace && protectedPathFor(path.resolve(workspace.path, String(args?.path || "")));
    if (guardrail) {
      console.warn(`coding__propose_edit refused: ${guardrail} is protected (#1000).`);
      return JSON.stringify({ status: "error", error: protectedPathMessage(guardrail) });
    }

    try {
      let proposedContent = args?.proposedContent;
      if (proposedContent === undefined && Array.isArray(args?.edits) && workspace) {
        const target = path.resolve(workspace.path, String(args?.path || ""));
        const rel = path.relative(path.resolve(workspace.path), target);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          return JSON.stringify({ status: "error", error: "path must be inside the workspace" });
        }
        const original = fs.readFileSync(target, "utf8");
        proposedContent = applyTargetedEdits(original, args.edits);
      }
      if (options.validateSyntax !== false && env.MANA_CODING_SYNTAX_CHECK !== "0" && proposedContent !== undefined) {
        const syntax = validateSyntaxBeforeProposal(args?.path, proposedContent);
        if (!syntax.ok) {
          return JSON.stringify({ status: "error", error: `Pre-proposal syntax validation failed: ${syntax.error}`, syntaxError: syntax.error });
        }
      }
      const proposal = editors.createEditProposal({
        path: args?.path,
        proposedContent,
        summary: args?.summary,
      });
      // Issue #622: before the diff reaches the user -- stored on the
      // proposal too, so the /editors proposal routes show it.
      if (options.reviewEdit) proposal.adversarialReview = await options.reviewEdit(proposal);
      const diffPath = writeDiffFile(proposal);
      return JSON.stringify({
        status: "ok",
        diffPath,
        relativePath: proposal.relativePath,
        summary: proposal.summary,
        proposalId: proposal.id,
        adversarialReview: proposal.adversarialReview || undefined,
        // #787: the goal review judges from tool results, so it sees the change.
        diff: String(proposal.diff || "").slice(0, 2000),
      });
    } catch (e) {
      return JSON.stringify({ status: "error", error: e.message || String(e) });
    }
  }

  return { listToolSchemas, executeTool, isKnownToolName: isCodingToolName };
}

module.exports = {
  CODING_TOOL_PREFIX,
  CODING_EDIT_TOOL_NAME,
  CODING_TEST_TOOL_NAME,
  CODING_VIEW_TOOL_NAME,
  CODING_LOCATE_TOOL_NAME,
  TOOL_SCHEMAS,
  ACI_TOOL_SCHEMAS,
  isCodingToolName,
  detectTestCommand,
  runTestCommand,
  createCodingToolSource,
  validateSyntaxBeforeProposal,
  applyTargetedEdits,
  TEST_ESTIMATE_SCHEMA,
};
