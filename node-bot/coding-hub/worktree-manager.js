const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const Diff = require("diff");
const { isInsideRoot } = require("../acp-path-guard");

const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const SAFE_REF_RE = /^[A-Za-z0-9_./~^{}-]{1,120}$/;

function runGitFile(args, { cwd, maxBuffer = DEFAULT_MAX_BUFFER, encoding = "utf8" } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        shell: false,
        windowsHide: true,
        maxBuffer,
        encoding,
      },
      (error, stdout, stderr) => {
        if (error) {
          const err = new Error(
            String(stderr || stdout || error.message || "git command failed").trim(),
          );
          err.code = error.code;
          err.stdout = stdout;
          err.stderr = stderr;
          return reject(err);
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

function validateSafeRunId(runId) {
  const value = String(runId || "").trim();
  if (!SAFE_RUN_ID_RE.test(value)) {
    throw new Error("Invalid runId: must match /^[A-Za-z0-9_-]{1,80}$/");
  }
  return value;
}

function validateSafeRef(ref) {
  const value = String(ref || "HEAD").trim();
  if (!value || value.startsWith("-") || value.includes("..") || !SAFE_REF_RE.test(value)) {
    throw new Error("Invalid git baseRef");
  }
  return value;
}

function splitNullStrings(bufferOrString) {
  const buf = Buffer.isBuffer(bufferOrString)
    ? bufferOrString
    : Buffer.from(String(bufferOrString || ""), "utf8");
  const items = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      if (i > start) {
        items.push(buf.subarray(start, i).toString("utf8"));
      }
      start = i + 1;
    }
  }
  if (start < buf.length) {
    items.push(buf.subarray(start).toString("utf8"));
  }
  return items;
}

function parseNameStatusZ(buffer) {
  const tokens = splitNullStrings(buffer);
  const entries = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const status = tokens[i];
    const relPath = tokens[i + 1];
    if (!status || !relPath) break;
    entries.push({ status: status.charAt(0), relativePath: relPath.replace(/\\/g, "/") });
  }
  return entries;
}

function bufferLooksBinary(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 8000));
  return sample.includes(0);
}

async function resolveRepoRoot(repoPath) {
  const clean = typeof repoPath === "string" ? repoPath.trim() : "";
  if (!clean || clean.includes("\0")) {
    throw new Error("repoPath is required");
  }
  const resolved = path.resolve(clean);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error("repoPath does not exist or is not a directory");
  }
  const { stdout } = await runGitFile(["-C", resolved, "rev-parse", "--show-toplevel"]);
  return path.resolve(String(stdout || "").trim());
}

function createWorktreeManager(options = {}) {
  const defaultRoot =
    options.worktreeRoot || path.join(os.tmpdir(), "mana-coding-hub-worktrees");

  async function createWorktree({
    repoPath,
    baseRef = "HEAD",
    worktreeRoot = defaultRoot,
    runId = `run-${crypto.randomUUID().slice(0, 12)}`,
  } = {}) {
    const repoRoot = await resolveRepoRoot(repoPath);
    const safeRef = validateSafeRef(baseRef);
    const safeRunId = validateSafeRunId(runId);

    const { stdout: commitOut } = await runGitFile([
      "-C",
      repoRoot,
      "rev-parse",
      "--verify",
      `${safeRef}^{commit}`,
    ]);
    const baseCommit = String(commitOut || "").trim();

    const resolvedRoot = path.resolve(worktreeRoot);
    fs.mkdirSync(resolvedRoot, { recursive: true });

    const worktreePath = path.resolve(resolvedRoot, safeRunId);
    if (!isInsideRoot(worktreePath, resolvedRoot)) {
      throw new Error("worktreePath escapes worktreeRoot");
    }
    if (fs.existsSync(worktreePath)) {
      throw new Error(`Worktree path already exists: ${worktreePath}`);
    }

    await runGitFile([
      "-C",
      repoRoot,
      "worktree",
      "add",
      "--detach",
      worktreePath,
      baseCommit,
    ]);

    return {
      runId: safeRunId,
      repoRoot,
      worktreePath,
      baseRef: safeRef,
      baseCommit,
    };
  }

  async function readGitBlob(worktreePath, baseCommit, relativePath) {
    const posixPath = relativePath.replace(/\\/g, "/");
    try {
      const { stdout } = await runGitFile(
        ["-C", worktreePath, "show", `${baseCommit}:${posixPath}`],
        { encoding: "buffer" },
      );
      const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || "");
      const isBinary = bufferLooksBinary(buf);
      return {
        isBinary,
        content: isBinary ? "" : buf.toString("utf8"),
      };
    } catch {
      return { isBinary: false, content: "" };
    }
  }

  function readWorktreeFile(worktreePath, relativePath) {
    const targetPath = path.resolve(worktreePath, relativePath);
    if (!isInsideRoot(targetPath, worktreePath)) {
      throw new Error(`Changed file escapes worktree: ${relativePath}`);
    }
    if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
      return { isBinary: false, content: "" };
    }
    const buf = fs.readFileSync(targetPath);
    const isBinary = bufferLooksBinary(buf);
    return {
      isBinary,
      content: isBinary ? "" : buf.toString("utf8"),
    };
  }

  async function collectWorktreeChanges({ worktreePath, baseCommit = "HEAD" } = {}) {
    if (!worktreePath || !fs.existsSync(worktreePath)) {
      throw new Error("worktreePath does not exist");
    }
    const resolvedWorktree = path.resolve(worktreePath);
    const safeBase = validateSafeRef(baseCommit);

    const { stdout: resolvedCommitOut } = await runGitFile([
      "-C",
      resolvedWorktree,
      "rev-parse",
      "--verify",
      `${safeBase}^{commit}`,
    ]);
    const resolvedBaseCommit = String(resolvedCommitOut || "").trim();

    const { stdout: trackedBuf } = await runGitFile(
      ["-C", resolvedWorktree, "diff", "--no-renames", "--name-status", "-z", resolvedBaseCommit],
      { encoding: "buffer" },
    );
    const trackedEntries = parseNameStatusZ(trackedBuf);

    const { stdout: untrackedBuf } = await runGitFile(
      ["-C", resolvedWorktree, "ls-files", "--others", "--exclude-standard", "-z"],
      { encoding: "buffer" },
    );
    const untrackedPaths = splitNullStrings(untrackedBuf).map((p) => p.replace(/\\/g, "/"));

    const byPath = new Map();
    for (const entry of trackedEntries) {
      if (entry.relativePath === ".git" || entry.relativePath.startsWith(".git/")) continue;
      let changeType = "modified";
      if (entry.status === "A") changeType = "added";
      else if (entry.status === "D") changeType = "deleted";
      byPath.set(entry.relativePath, { relativePath: entry.relativePath, changeType });
    }
    for (const relPath of untrackedPaths) {
      if (!relPath || relPath === ".git" || relPath.startsWith(".git/")) continue;
      if (!byPath.has(relPath)) {
        byPath.set(relPath, { relativePath: relPath, changeType: "added" });
      }
    }

    const changes = [];
    for (const item of [...byPath.values()].sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath),
    )) {
      const { relativePath, changeType } = item;
      let before = { isBinary: false, content: "" };
      let after = { isBinary: false, content: "" };

      if (changeType === "modified") {
        before = await readGitBlob(resolvedWorktree, resolvedBaseCommit, relativePath);
        after = readWorktreeFile(resolvedWorktree, relativePath);
      } else if (changeType === "added") {
        after = readWorktreeFile(resolvedWorktree, relativePath);
      } else if (changeType === "deleted") {
        before = await readGitBlob(resolvedWorktree, resolvedBaseCommit, relativePath);
      }

      const isBinary = before.isBinary || after.isBinary;
      const diff = isBinary
        ? `Binary files ${relativePath} differ`
        : Diff.createTwoFilesPatch(
            relativePath,
            relativePath,
            before.content,
            after.content,
            "",
            "",
            { context: 3 },
          );

      changes.push({
        relativePath,
        changeType,
        beforeContent: before.content,
        afterContent: after.content,
        diff,
        isBinary,
      });
    }

    const summary = {
      total: changes.length,
      modified: changes.filter((c) => c.changeType === "modified").length,
      added: changes.filter((c) => c.changeType === "added").length,
      deleted: changes.filter((c) => c.changeType === "deleted").length,
    };

    return {
      baseCommit: resolvedBaseCommit,
      worktreePath: resolvedWorktree,
      changes,
      summary,
    };
  }

  async function cleanupWorktree({ repoPath, worktreePath } = {}) {
    if (!worktreePath) {
      return { removed: false, worktreePath: null };
    }
    const resolvedWorktree = path.resolve(worktreePath);
    let repoRoot = null;
    if (repoPath) {
      try {
        repoRoot = await resolveRepoRoot(repoPath);
      } catch {
        repoRoot = path.resolve(repoPath);
      }
    }

    if (repoRoot && fs.existsSync(repoRoot)) {
      try {
        await runGitFile(["-C", repoRoot, "worktree", "remove", "--force", resolvedWorktree]);
      } catch {
        // Fallback removal below handles partial/locked directories cleanly.
      }
    }

    if (fs.existsSync(resolvedWorktree)) {
      fs.rmSync(resolvedWorktree, { recursive: true, force: true });
    }

    if (repoRoot && fs.existsSync(repoRoot)) {
      try {
        await runGitFile(["-C", repoRoot, "worktree", "prune"]);
      } catch {
        // Best-effort prune
      }
    }

    return {
      removed: !fs.existsSync(resolvedWorktree),
      worktreePath: resolvedWorktree,
    };
  }

  return {
    createWorktree,
    collectWorktreeChanges,
    cleanupWorktree,
  };
}

module.exports = {
  createWorktreeManager,
  validateSafeRunId,
  validateSafeRef,
};
