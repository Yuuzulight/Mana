const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { createClaudeCodeRunner, claudeCodeAvailable } = require("../ai/claude-code-runner");
const { defaultCommandResolver } = require("../zed-integration");
const { isInsideRoot } = require("../acp-path-guard");

const { refuseIfLocalOnly } = require("../local-only");
const { canonical, protectedPathFor } = require("../protected-paths");
const os = require("node:os");

const VALID_KINDS = new Set(["local", "cloud"]);

function execFileAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { ...options, shell: false, windowsHide: true }, (error, stdout, stderr) => {
      if (error) {
        const err = new Error(String(stderr || stdout || error.message || "command failed").trim());
        err.code = error.code;
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
    });
  });
}

function quoteWindowsCmdArg(value) {
  const str = String(value);
  if (str.includes('"')) {
    throw new Error("argument cannot contain a double quote");
  }
  return `"${str}"`;
}

function buildExecInvocation(command, args, platform = process.platform) {
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(command)) {
    return { command, args };
  }
  return {
    command: "cmd.exe",
    args: [
      "/d",
      "/s",
      "/c",
      [quoteWindowsCmdArg(command), ...args.map(quoteWindowsCmdArg)].join(" "),
    ],
  };
}

function createWorktreePolicy(worktreePath) {
  const resolvedRoot = path.resolve(worktreePath);
  const tools = [
    {
      type: "function",
      function: {
        name: "coding_hub__read_file",
        description: "Read a file inside the isolated worktree.",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "coding_hub__write_file",
        description: "Write a file inside the isolated worktree.",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
          required: ["path", "content"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "coding_hub__list_files",
        description: "List files in a directory inside the isolated worktree.",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
        },
      },
    },
  ];
  const known = new Set(tools.map((t) => t.function.name));

  function resolveSafe(relPath = ".") {
    const target = path.resolve(resolvedRoot, String(relPath || "."));
    if (!isInsideRoot(target, resolvedRoot)) {
      throw new Error("Path escapes isolated worktree");
    }
    return target;
  }

  return {
    tools,
    isKnownTool: (name) => known.has(name),
    async executeTool(name, args = {}) {
      if (name === "coding_hub__read_file") {
        const target = resolveSafe(args.path);
        return fs.readFileSync(target, "utf8");
      }
      if (name === "coding_hub__write_file") {
        const target = resolveSafe(args.path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, String(args.content ?? ""), "utf8");
        return `Wrote ${args.path}`;
      }
      if (name === "coding_hub__list_files") {
        const target = resolveSafe(args.path || ".");
        return JSON.stringify(fs.readdirSync(target));
      }
      throw new Error(`Unknown tool: ${name}`);
    },
  };
}

function createLocalAdapter(options = {}) {
  const localRunner = typeof options.localRunner === "function" ? options.localRunner : null;
  const checkAvailable =
    typeof options.isLocalAvailable === "function"
      ? options.isLocalAvailable
      : () => options.localAvailable !== false;

  return {
    id: "local",
    name: "Mana Local Agent",
    kind: "local",
    description: "Mana's own local coding agent (free, private, offline).",
    async isAvailable() {
      return Boolean(await checkAvailable());
    },
    async getAvailability() {
      const available = Boolean(await checkAvailable());
      return {
        available,
        reason: available ? null : "Mana's local coding model is not available",
      };
    },
    async run({ task, worktreePath, signal, onProgress }) {
      if (signal?.aborted) {
        return { ok: false, cancelled: true, error: "Cancelled" };
      }
      onProgress?.({
        stage: "starting",
        message: "Starting Mana's local coding agent...",
        percent: 10,
      });
      if (!localRunner) {
        throw new Error("Local coding agent runner is not configured");
      }
      const result = await localRunner({ task, worktreePath, signal, onProgress });
      return {
        ok: result?.ok !== false,
        summary: result?.summary || result?.content || "Local agent completed",
        output: result?.output ?? result?.content ?? "",
        error: result?.error || null,
      };
    },
  };
}

function createClaudeCodeAdapter(options = {}) {
  const env = options.env || process.env;
  const availableFn = options.claudeCodeAvailableFn || claudeCodeAvailable;
  const runnerFactory = options.claudeCodeRunnerFactory || createClaudeCodeRunner;
  const createToolsForWorktree = options.createToolsForWorktree || createWorktreePolicy;

  return {
    id: "claude-code",
    name: "Claude Code",
    kind: "cloud",
    description: "Anthropic Claude Code over ACP (cloud model; requires explicit approval).",
    async isAvailable() {
      const reason = await availableFn({ env });
      return reason === null;
    },
    async getAvailability() {
      const reason = await availableFn({ env });
      return {
        available: reason === null,
        reason,
      };
    },
    async run({ task, worktreePath, signal, onProgress }) {
      if (signal?.aborted) {
        return { ok: false, cancelled: true, error: "Cancelled" };
      }
      onProgress?.({
        stage: "starting",
        message: "Starting Claude Code in isolated worktree...",
        percent: 10,
      });

      const runner =
        options.claudeRunner ||
        runnerFactory({
          model: options.claudeModel || "sonnet",
          env,
          worktree: worktreePath,
        });
      const tools = createToolsForWorktree(worktreePath);
      const result = await runner(task, tools, {
        goal: task,
        cancelled: () => Boolean(signal?.aborted),
      });

      if (result?.unavailable) {
        return {
          ok: false,
          unavailable: result.unavailable,
          error: result.unavailable,
          output: result.content || "",
        };
      }
      if (result?.usageLimit) {
        return {
          ok: false,
          usageLimit: true,
          error: result.content || "Claude Code usage limit reached",
          output: result.content || "",
        };
      }

      onProgress?.({
        stage: "finished",
        message: "Claude Code finished generating changes.",
        percent: 90,
      });
      return {
        ok: true,
        summary: result?.content || "Claude Code completed",
        output: result?.content || "",
        rounds: result?.rounds || 0,
        usage: result?.usage || null,
      };
    },
  };
}

function createCodexAdapter(options = {}) {
  const env = options.env || process.env;
  const commandResolver = options.commandResolver || defaultCommandResolver;
  const execFn = options.execFileFn || execFileAsync;
  const platform = options.platform || process.platform;
  const configuredBin = options.codexBin || env.MANA_CODEX_BIN || "";

  function resolveCodexBinary() {
    const trimmed = typeof configuredBin === "string" ? configuredBin.trim() : "";
    if (trimmed) {
      if (!fs.existsSync(trimmed)) {
        return {
          available: false,
          command: null,
          reason: `MANA_CODEX_BIN does not exist: ${trimmed}`,
        };
      }
      return { available: true, command: trimmed, reason: null };
    }
    const found = commandResolver("codex");
    if (found) {
      return { available: true, command: found, reason: null };
    }
    return {
      available: false,
      command: null,
      reason: "Codex CLI was not found. Add codex to PATH or set MANA_CODEX_BIN.",
    };
  }

  return {
    id: "codex",
    name: "Codex",
    kind: "cloud",
    description: "OpenAI Codex CLI (cloud model; requires explicit approval).",
    async isAvailable() {
      return resolveCodexBinary().available;
    },
    async getAvailability() {
      const status = resolveCodexBinary();
      return {
        available: status.available,
        command: status.command,
        reason: status.reason,
      };
    },
    async run({ task, worktreePath, signal, onProgress }) {
      if (signal?.aborted) {
        return { ok: false, cancelled: true, error: "Cancelled" };
      }
      refuseIfLocalOnly("Codex", env);
      const root = options.worktreeRoot || path.join(os.tmpdir(), "mana-coding-hub-worktrees");
      if (!worktreePath || !path.isAbsolute(worktreePath) || !isInsideRoot(worktreePath, root) ||
          canonical(worktreePath) === canonical(root) || protectedPathFor(worktreePath) ||
          !fs.statSync(worktreePath).isDirectory()) {
        throw new Error("Codex requires an isolated worktree inside the configured worktree root");
      }
      const status = resolveCodexBinary();
      if (!status.available || !status.command) {
        return {
          ok: false,
          unavailable: status.reason,
          error: status.reason,
        };
      }

      onProgress?.({
        stage: "starting",
        message: "Starting Codex in isolated worktree...",
        percent: 10,
      });

      // Keep prompt text out of option parsing. No automatic approval or extra writable roots.
      const rawArgs = ["exec", "--cd", worktreePath, "--sandbox", "workspace-write", "--", String(task || "")];
      const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) =>
        !/key|token|secret|password|credential/i.test(name) &&
        /^(path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|home|userprofile|appdata|localappdata|codex_home)$/i.test(name)
      ));
      const invocation = buildExecInvocation(status.command, rawArgs, platform);
      const { stdout, stderr } = await execFn(invocation.command, invocation.args, {
        cwd: worktreePath,
        env: childEnv,
        signal,
        maxBuffer: 16 * 1024 * 1024,
        timeout: Number(options.codexTimeoutMs || 10 * 60 * 1000),
      });

      onProgress?.({
        stage: "finished",
        message: "Codex finished generating changes.",
        percent: 90,
      });

      return {
        ok: true,
        summary: stdout.trim() || "Codex completed",
        output: stdout.trim(),
        stderr: stderr.trim(),
      };
    },
  };
}

function validateAdapter(adapter) {
  if (!adapter || typeof adapter !== "object") {
    throw new Error("Adapter must be an object");
  }
  const id = String(adapter.id || "").trim().toLowerCase();
  if (!id || !/^[a-z0-9_-]{1,40}$/.test(id)) {
    throw new Error("Adapter id must match /^[a-z0-9_-]{1,40}$/");
  }
  const name = String(adapter.name || id).trim();
  const kind = String(adapter.kind || "").trim().toLowerCase();
  if (!VALID_KINDS.has(kind)) {
    throw new Error(`Adapter kind must be "local" or "cloud" (got "${adapter.kind}")`);
  }
  if (typeof adapter.isAvailable !== "function") {
    throw new Error(`Adapter "${id}" must implement isAvailable()`);
  }
  if (typeof adapter.run !== "function") {
    throw new Error(`Adapter "${id}" must implement run({ task, worktreePath, signal, onProgress })`);
  }
  return {
    ...adapter,
    id,
    name,
    kind,
  };
}

function createAgentRegistry(options = {}) {
  const adapters = new Map();

  function register(adapter) {
    const normalized = validateAdapter(adapter);
    adapters.set(normalized.id, normalized);
    return normalized;
  }

  function unregister(id) {
    return adapters.delete(String(id || "").trim().toLowerCase());
  }

  function get(id) {
    return adapters.get(String(id || "").trim().toLowerCase()) || null;
  }

  function has(id) {
    return adapters.has(String(id || "").trim().toLowerCase());
  }

  function list() {
    return [...adapters.values()].map((adapter) => ({
      id: adapter.id,
      name: adapter.name,
      kind: adapter.kind,
      description: adapter.description || "",
    }));
  }

  async function checkAvailability(id) {
    const adapter = get(id);
    if (!adapter) {
      return { available: false, reason: `Unknown agent: ${id}` };
    }
    try {
      if (typeof adapter.getAvailability === "function") {
        const res = await adapter.getAvailability();
        return {
          available: Boolean(res?.available),
          reason: res?.reason || null,
        };
      }
      const raw = await adapter.isAvailable();
      if (raw && typeof raw === "object") {
        return {
          available: Boolean(raw.available),
          reason: raw.reason || null,
        };
      }
      return {
        available: Boolean(raw),
        reason: raw ? null : `${adapter.name} is unavailable`,
      };
    } catch (error) {
      return {
        available: false,
        reason: error?.message || String(error),
      };
    }
  }

  async function listWithAvailability() {
    const entries = [];
    for (const adapter of adapters.values()) {
      const status = await checkAvailability(adapter.id);
      entries.push({
        id: adapter.id,
        name: adapter.name,
        kind: adapter.kind,
        description: adapter.description || "",
        available: status.available,
        reason: status.reason,
      });
    }
    return entries;
  }

  if (options.includeBuiltins !== false) {
    register(createLocalAdapter(options));
    register(createClaudeCodeAdapter(options));
    register(createCodexAdapter(options));
  }

  if (Array.isArray(options.adapters)) {
    for (const adapter of options.adapters) {
      register(adapter);
    }
  }

  return {
    register,
    unregister,
    get,
    has,
    list,
    checkAvailability,
    listWithAvailability,
  };
}

module.exports = {
  createAgentRegistry,
  createClaudeCodeAdapter,
  createCodexAdapter,
  createLocalAdapter,
  createWorktreePolicy,
  buildExecInvocation,
};
