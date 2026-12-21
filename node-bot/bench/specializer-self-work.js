"use strict";

// Only the opt-in throwaway benchmark consumes the specialist rule. No production wiring.
const { active } = require("./specialize");
const { baseline, hints, hash } = require("./specializer-policy");
function prepare(dir, model, prompt) {
  const id = active(dir, model, "coding");
  return { id, prompt: id === baseline ? prompt : prompt + "\nLocal experiment lesson: " + hints[id] };
}
function scopedLoop(dir, model, runLoop, observe) {
  return async (prompt, policy, opts) => {
    const applied = prepare(dir, model, prompt);
    const allowed = new Set(["self_work__files", "self_work__read", "self_work__search", "self_work__plan",
      "coding__propose_edit", "coding__run_tests", "self_work__review", "session_goal__finish"]);
    const tools = policy.tools.filter(t => allowed.has(t.function.name));
    const actions = [];
    let failed = false, edit, closed = false;
    const reply = await runLoop(applied.prompt, {
      ...policy, tools,
      async executeTool(name, args) {
        if (closed) throw new Error("LOOP_CLOSED");
        try {
          if (!allowed.has(name) || args?.execution === "unrestricted") throw new Error("DENIED_ACTION");
          if (name === "coding__propose_edit" && (args.path !== "node-bot/value.js" ||
            !/^module\.exports = (0|[1-9]\d{0,5});\n?$/.test(args.new_text) ||
            Object.keys(args).some(k => !["path", "new_text", "summary"].includes(k)))) throw new Error("DENIED_EDIT");
          if (name === "coding__run_tests" && args.path !== "node-bot/test/value.test.js") throw new Error("DENIED_TEST");
          const result = await policy.executeTool(name, args);
          let data;
          try { data = JSON.parse(result); } catch { /* plain text inspection */ }
          if (data?.error || (data?.status && data.status !== "ok") || data?.passed === false) throw new Error("TOOL_FAILED");
          if (name === "coding__propose_edit") {
            if (data?.status !== "ok" || data.relativePath !== "node-bot/value.js" || !data.diff) throw new Error("UNVERIFIED_EDIT");
            edit = args.new_text;
          }
          if (name === "coding__run_tests" && (data?.status !== "ok" || data.passed !== true)) throw new Error("UNVERIFIED_TEST");
          actions.push(name);
          return result;
        } catch (error) { failed = true; throw error; }
      },
    }, opts);
    closed = true;
    observe({ id: applied.id, prompt: hash(applied.prompt), actions, failed, edit });
    return reply;
  };
}
module.exports = { prepare, scopedLoop };

async function finalCheck(root, source, observation) {
  const fs = require("node:fs");
  const path = require("node:path");
  const crypto = require("node:crypto");
  const snapshot = fs.readFileSync(source, "utf8");
  if (observation.failed || !observation.edit || snapshot.trimEnd() !== observation.edit.trimEnd()) {
    return { passed: false, reason: "NO_VERIFIED_EDIT" };
  }
  if (process.platform !== "win32") throw new Error("NATIVE_SANDBOX_REQUIRED");
  const cwd = fs.mkdtempSync(path.join(root, "bench-oracle-"));
  const challenge = crypto.randomBytes(24).toString("hex");
  const digest = crypto.createHash("sha256").update(snapshot).digest("hex");
  fs.writeFileSync(path.join(cwd, "value.js"), snapshot);
  fs.writeFileSync(path.join(cwd, "challenge"), challenge);
  fs.writeFileSync(path.join(cwd, "check.cjs"), fs.readFileSync(path.join(__dirname, "specializer-oracle.cjs")), { flag: "wx" });
  const gate = require("./self-work-bench").benchTestGate(root);
  const type = "self-work-sandbox-tests";
  gate.registerExecutor(type, () => require("../tools/native-execution").runSandboxedTestCommand("node check.cjs", cwd));
  const { status, result } = await gate.requestApproval(type, { payload: { cwd, unrestricted: false } });
  const ok = snapshot.trim() === "module.exports = 36;";
  if (status !== "approved" || result?.timedOut !== false || result.exitCode !== (ok ? 0 : 1) ||
      result.output.trim() !== JSON.stringify({ challenge, digest, ok }) || fs.readFileSync(source, "utf8") !== snapshot) {
    throw new Error("INVALID_SANDBOX_RESULT");
  }
  return { passed: ok, sandbox: "AppContainer", digest, exitCode: result.exitCode };
}

// Exercise the actual self-work policy with an injected local tool-aware loop.
// A fresh scratch repo per arm prevents prior edits appearing in the rollback arm.
async function measureWork(dir, model, runLoop) {
  const fs = require("node:fs");
  const path = require("node:path");
  const { execFileSync } = require("node:child_process");
  const { benchTestGate } = require("./self-work-bench");
  const { createSelfWork } = require("../self-work");
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "specialist-policy-"));
  const repo = path.join(root, "bench-value");
  const source = path.join(repo, "node-bot/value.js");
  const git = (...args) => execFileSync("git", args, { cwd: repo, windowsHide: true, stdio: "pipe" });
  try {
    fs.mkdirSync(path.join(repo, "node-bot/test"), { recursive: true });
    fs.writeFileSync(source, "module.exports = -1;\n");
    fs.writeFileSync(path.join(repo, "node-bot/test/value.test.js"),
      "const text = require('node:fs').readFileSync('value.js','utf8'); require('node:assert/strict').match(text.trim(), /^module\\.exports = \\d+;$/);\n");
    git("init", "-q");
    git("add", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=test@localhost", "-c", "commit.gpgSign=false", "commit", "-qm", "base");
    let observation;
    const runner = createSelfWork({ repoRoot: repo, worktreesDir: root, approvalGate: benchTestGate(root),
      onEvent() {}, runLoop: scopedLoop(dir, model, runLoop, row => { observation = row; }),
      ...(process.platform === "win32" ? {} : { runTests: async () => { throw new Error("NATIVE_SANDBOX_REQUIRED"); } }),
    });
    const result = await runner.bench({ number: 935, title: "Correct value",
      body: "Set node-bot/value.js to export the count of hours in one and a half days. Keep the test unchanged." }, repo);
    if (result.error || !observation) throw new Error("POLICY_FAILED");
    return { ...observation, ...await finalCheck(root, source, observation) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
module.exports.measureWork = measureWork;

// Only adopt the isolated, separately supervised Aether instance. Never start a
// replacement process or follow a redirect. The normal policy chooses all actions.
async function measureAetherWork(dir) {
  const model = { name: "model.gguf", port: 57670 };
  const { createLlamaServerRuntime, withLocalTimeouts } = require("../ai/llama-server-runtime");
  const { identity } = require("./specializer-live");
  const send = withLocalTimeouts(globalThis.fetch);
  const deadline = AbortSignal.timeout(540000);
  const local = async (url, init = {}) => {
    const u = new URL(url);
    if (u.origin !== "http://127.0.0.1:57670" || !["/health", "/props", "/v1/models", "/v1/chat/completions"].includes(u.pathname)) {
      throw new Error("LOCAL_ONLY");
    }
    const response = await send(u.href, { ...init, redirect: "error", signal: AbortSignal.any([deadline, init.signal].filter(Boolean)) });
    if (!response.ok) throw new Error("HTTP_FAILURE");
    if (u.pathname === "/v1/chat/completions" && (await response.clone().json()).model !== model.name) throw new Error("MODEL_MISMATCH");
    return response;
  };
  async function check() {
    const values = [];
    for (const route of ["health", "props", "v1/models"]) values.push(await (await local("http://127.0.0.1:57670/" + route)).json());
    identity(...values);
  }
  const deny = () => { throw new Error("SPAWN_DENIED"); };
  const runtime = createLlamaServerRuntime({ env: { LLAMA_SERVER_BIN: "/aether", LLAMA_SERVER_PORT: "57670",
    LLAMA_MODEL: "/model.gguf", LLAMA_CONTEXT: "4096", MANA_LOCAL_ONLY: "1" }, threads: 2,
    spawn: deny, execFile: deny, fetch: local });
  await check();
  const result = await measureWork(dir, model, (prompt, policy, opts) =>
    runtime.runToolAwareReply(prompt, policy, { ...opts, maxTokens: 192, maxRounds: 6, thinking: false, maxMs: 540000 }));
  await check();
  return result;
}
module.exports.measureAetherWork = measureAetherWork;
