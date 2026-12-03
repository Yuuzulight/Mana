const { validateSafeRunId } = require("./worktree-manager");
const { parseExplicitAgentRequest } = require("./handoff-policy");

const DEFAULT_MAX_PIECES = 12;
const FILE_TOKEN_RE =
  /(?:^|[\s(`'"])((?:\.?[\\/])?[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)+[\\/]?|(?:\.?[\\/])?[A-Za-z0-9_.-]+[\\/]|[A-Za-z0-9_-]+\.(?:js|ts|jsx|tsx|mjs|cjs|cs|py|md|json|yaml|yml|resx|csproj|txt|html|css|sh|ps1))(?=$|[\s,;:)`'"])/g;

function normalizeExpectedFilePath(rawPath) {
  if (typeof rawPath !== "string") {
    throw new Error("expectedFiles entries must be strings");
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.length > 512) {
    throw new Error("expectedFiles entry must be a valid non-empty relative path");
  }
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith("\\\\")) {
    throw new Error(`expectedFiles entry must be repo-relative: ${rawPath}`);
  }
  let normalized = trimmed.replace(/\\/g, "/").replace(/\/+/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/^\/+/, "").replace(/\/+$/, "");
  if (/(?:^|\/)\.\.(?:\/|$)/.test(normalized)) {
    throw new Error(`expectedFiles entry must not contain '..' traversal segments: ${rawPath}`);
  }
  return normalized || ".";
}

function pathsOverlap(pathA, pathB, { caseInsensitive = process.platform === "win32" } = {}) {
  let a = normalizeExpectedFilePath(pathA);
  let b = normalizeExpectedFilePath(pathB);
  if (caseInsensitive) {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  if (a === "." || b === ".") return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function extractExpectedFilesFromText(text) {
  const found = [];
  const seen = new Set();
  const str = String(text || "");
  FILE_TOKEN_RE.lastIndex = 0;
  let match;
  while ((match = FILE_TOKEN_RE.exec(str)) !== null) {
    const raw = match[1];
    try {
      const normalized = normalizeExpectedFilePath(raw);
      if (!seen.has(normalized)) {
        seen.add(normalized);
        found.push(normalized);
      }
    } catch {
      // Ignore malformed token
    }
  }
  return found;
}

function formatPieceTitle(text) {
  const clean = String(text || "").trim().replace(/\s+/g, " ").replace(/[.;,]+$/, "");
  if (!clean) return "Work piece";
  const capitalized = clean.charAt(0).toUpperCase() + clean.slice(1);
  return capitalized.length > 80 ? `${capitalized.slice(0, 77)}...` : capitalized;
}

function splitNumberedItems(text) {
  const matches = [...text.matchAll(/(?:^|[\n,;])[ \t]*\d{1,2}[.):-][ \t]+/g)];
  if (matches.length < 2) return null;
  const items = [];
  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const chunk = text.slice(start, end).trim().replace(/[,;]+$/, "").trim();
    if (chunk) items.push(chunk);
  }
  return items.length >= 2 ? items : null;
}

function splitBulletItems(text) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const bulletLines = lines.filter((line) => /^[-*]\s+/.test(line));
  if (bulletLines.length >= 2 && bulletLines.length === lines.length) {
    return bulletLines.map((line) => line.replace(/^[-*]\s+/, "").trim()).filter(Boolean);
  }
  return null;
}

function splitClauses(text) {
  const byLineOrSemi = text
    .split(/[\r\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (byLineOrSemi.length >= 2) return byLineOrSemi;

  const collapsed = text
    .split(/[ \t]+/)
    .join(" ")
    .trim();

  const byComma = collapsed
    .split(",")
    .map((s) => s.trim().replace(/^(?:and then|then|and|also) /i, "").trim())
    .filter(Boolean);
  if (byComma.length >= 2) return byComma;

  const byThen = collapsed
    .split(/ (?:and )?then /i)
    .map((s) => s.trim())
    .filter(Boolean);
  if (byThen.length >= 2) return byThen;

  const byAnd = collapsed
    .split(/ and (?=(?:add|build|clean|create|doc|docs|document|edit|fix|implement|refactor|remove|test|update|wire|write)\b)/i)
    .map((s) => s.trim())
    .filter(Boolean);
  if (byAnd.length >= 2) return byAnd;

  return [text.trim()];
}

function splitGoalIntoPieces(
  goal,
  {
    availableAgentIds = ["local", "claude-code", "codex"],
    defaultAgent = "local",
    projectPreference = null,
    maxPieces = DEFAULT_MAX_PIECES,
  } = {},
) {
  const cleanGoal = typeof goal === "string" ? goal.trim() : "";
  if (!cleanGoal) {
    throw new Error("goal is required");
  }

  const rawChunks =
    splitNumberedItems(cleanGoal) || splitBulletItems(cleanGoal) || splitClauses(cleanGoal);
  const boundedChunks = rawChunks.slice(0, Math.max(1, Number(maxPieces) || DEFAULT_MAX_PIECES));

  return boundedChunks.map((chunk, index) => {
    const cleanTask = chunk.replace(/^\d{1,2}\s*[.):-]\s+/, "").trim();
    const explicit = parseExplicitAgentRequest(cleanTask, availableAgentIds);
    const agentId =
      explicit?.agentId ||
      (projectPreference?.preferredAgent && availableAgentIds.includes(projectPreference.preferredAgent)
        ? projectPreference.preferredAgent
        : defaultAgent);

    return {
      id: `piece-${index + 1}`,
      title: formatPieceTitle(cleanTask),
      task: cleanTask,
      agentId,
      expectedFiles: extractExpectedFilesFromText(cleanTask),
      dependsOn: [],
    };
  });
}

function validateDag(pieces) {
  const pieceMap = new Map(pieces.map((p) => [p.id, p]));
  for (const piece of pieces) {
    for (const depId of piece.dependsOn) {
      if (depId === piece.id) {
        throw new Error(`Piece "${piece.id}" cannot depend on itself`);
      }
      if (!pieceMap.has(depId)) {
        throw new Error(`Piece "${piece.id}" depends on unknown piece "${depId}"`);
      }
    }
  }

  const visiting = new Set();
  const visited = new Set();
  function dfs(id) {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new Error(`Circular dependency detected involving piece "${id}"`);
    }
    visiting.add(id);
    const piece = pieceMap.get(id);
    for (const depId of piece.dependsOn) {
      dfs(depId);
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const piece of pieces) {
    dfs(piece.id);
  }
}

function dependsTransitively(fromId, targetId, pieceMap, seen = new Set()) {
  if (fromId === targetId) return true;
  if (seen.has(fromId)) return false;
  seen.add(fromId);
  const piece = pieceMap.get(fromId);
  if (!piece) return false;
  for (const depId of piece.dependsOn) {
    if (depId === targetId || dependsTransitively(depId, targetId, pieceMap, seen)) {
      return true;
    }
  }
  return false;
}

function normalizePlanPieces(
  rawPieces,
  {
    availableAgentIds = null,
    defaultAgent = "local",
    projectPreference = null,
    maxPieces = DEFAULT_MAX_PIECES,
  } = {},
) {
  if (!Array.isArray(rawPieces) || rawPieces.length === 0) {
    throw new Error("pieces must be a non-empty array");
  }
  if (rawPieces.length > maxPieces) {
    throw new Error(`Team plan supports at most ${maxPieces} pieces`);
  }

  const allowedIds = Array.isArray(availableAgentIds)
    ? availableAgentIds.map((id) => String(id || "").trim().toLowerCase()).filter(Boolean)
    : null;
  const seenIds = new Set();

  const normalized = rawPieces.map((raw, index) => {
    if (!raw || typeof raw !== "object") {
      throw new Error(`Piece at index ${index} must be an object`);
    }
    const id = validateSafeRunId(raw.id ? String(raw.id).trim() : `piece-${index + 1}`);
    if (seenIds.has(id)) {
      throw new Error(`Duplicate piece id: ${id}`);
    }
    seenIds.add(id);

    const task = typeof raw.task === "string" ? raw.task.trim() : "";
    if (!task) {
      throw new Error(`Piece "${id}" must have a non-empty task`);
    }

    const title =
      typeof raw.title === "string" && raw.title.trim()
        ? raw.title.trim().slice(0, 120)
        : formatPieceTitle(task);

    const requestedAgent = raw.agentId ?? raw.agent ?? raw.requestedAgent ?? null;
    let agentId = requestedAgent ? String(requestedAgent).trim().toLowerCase() : "";
    if (!agentId) {
      const explicit = parseExplicitAgentRequest(task, allowedIds || ["local", "claude-code", "codex"]);
      agentId =
        explicit?.agentId ||
        (projectPreference?.preferredAgent ? String(projectPreference.preferredAgent).trim().toLowerCase() : "") ||
        defaultAgent;
    }
    if (allowedIds && !allowedIds.includes(agentId)) {
      throw new Error(`Unknown coding agent "${agentId}" for piece "${id}"`);
    }

    const expectedFilesInput = Array.isArray(raw.expectedFiles) ? raw.expectedFiles : [];
    const expectedFiles = [];
    const seenFiles = new Set();
    for (const file of expectedFilesInput) {
      const norm = normalizeExpectedFilePath(String(file));
      if (!seenFiles.has(norm)) {
        seenFiles.add(norm);
        expectedFiles.push(norm);
      }
    }

    const depsInput = Array.isArray(raw.dependsOn) ? raw.dependsOn : [];
    const dependsOn = [];
    const seenDeps = new Set();
    for (const dep of depsInput) {
      const depId = validateSafeRunId(String(dep));
      if (!seenDeps.has(depId)) {
        seenDeps.add(depId);
        dependsOn.push(depId);
      }
    }

    return {
      id,
      title,
      task,
      agentId,
      expectedFiles,
      dependsOn,
    };
  });

  validateDag(normalized);
  return normalized;
}

function detectAndResolveFileConflicts(
  pieces,
  { autoSerialize = true, caseInsensitive = process.platform === "win32" } = {},
) {
  const cloned = pieces.map((piece) => ({
    ...piece,
    expectedFiles: [...(piece.expectedFiles || [])],
    dependsOn: [...(piece.dependsOn || [])],
    fileConflicts: [],
    hasFileConflict: false,
  }));
  const pieceMap = new Map(cloned.map((p) => [p.id, p]));
  const fileConflicts = [];

  for (let i = 0; i < cloned.length; i += 1) {
    for (let j = i + 1; j < cloned.length; j += 1) {
      const pieceA = cloned[i];
      const pieceB = cloned[j];
      const overlaps = [];
      const seenPairs = new Set();

      for (const fileA of pieceA.expectedFiles) {
        for (const fileB of pieceB.expectedFiles) {
          if (pathsOverlap(fileA, fileB, { caseInsensitive })) {
            const key = `${fileA}<->${fileB}`;
            if (!seenPairs.has(key)) {
              seenPairs.add(key);
              overlaps.push({ fileA, fileB });
            }
          }
        }
      }

      if (overlaps.length === 0) continue;

      const files = [
        ...new Set(overlaps.flatMap((o) => (o.fileA === o.fileB ? [o.fileA] : [o.fileA, o.fileB]))),
      ].sort();

      const bDependsOnA = dependsTransitively(pieceB.id, pieceA.id, pieceMap);
      const aDependsOnB = dependsTransitively(pieceA.id, pieceB.id, pieceMap);

      let resolution = "flagged";
      let serializedAfter = null;

      if (bDependsOnA) {
        resolution = "serialized";
        serializedAfter = pieceA.id;
      } else if (aDependsOnB) {
        resolution = "serialized";
        serializedAfter = pieceB.id;
      } else if (autoSerialize) {
        pieceB.dependsOn.push(pieceA.id);
        resolution = "serialized";
        serializedAfter = pieceA.id;
      }

      const conflict = {
        pieceA: pieceA.id,
        pieceB: pieceB.id,
        files,
        overlaps,
        resolution,
        serializedAfter,
      };
      fileConflicts.push(conflict);

      pieceA.hasFileConflict = true;
      pieceB.hasFileConflict = true;
      pieceA.fileConflicts.push(conflict);
      pieceB.fileConflicts.push(conflict);
    }
  }

  validateDag(cloned);
  return {
    pieces: cloned,
    fileConflicts,
    hasFileConflicts: fileConflicts.length > 0,
    conflictPolicy: autoSerialize ? "serialize" : "flag",
  };
}

function createTeamPlanner(options = {}) {
  const splitGoalFn = typeof options.splitGoalFn === "function" ? options.splitGoalFn : null;
  const maxPieces = Number(options.maxPieces || DEFAULT_MAX_PIECES);

  async function propose({
    goal,
    pieces = null,
    availableAgentIds = ["local", "claude-code", "codex"],
    defaultAgent = "local",
    projectPreference = null,
    autoSerializeConflicts = true,
  } = {}) {
    const cleanGoal = typeof goal === "string" ? goal.trim() : "";
    if (!cleanGoal) {
      throw new Error("goal is required");
    }

    let rawPieces = pieces;
    if (!rawPieces) {
      rawPieces = splitGoalFn
        ? await splitGoalFn({ goal: cleanGoal, availableAgentIds, defaultAgent, projectPreference })
        : splitGoalIntoPieces(cleanGoal, {
            availableAgentIds,
            defaultAgent,
            projectPreference,
            maxPieces,
          });
    }

    const normalized = normalizePlanPieces(rawPieces, {
      availableAgentIds,
      defaultAgent,
      projectPreference,
      maxPieces,
    });
    return detectAndResolveFileConflicts(normalized, {
      autoSerialize: autoSerializeConflicts !== false,
    });
  }

  function replan({
    pieces,
    availableAgentIds = ["local", "claude-code", "codex"],
    defaultAgent = "local",
    projectPreference = null,
    autoSerializeConflicts = true,
  } = {}) {
    const normalized = normalizePlanPieces(pieces, {
      availableAgentIds,
      defaultAgent,
      projectPreference,
      maxPieces,
    });
    return detectAndResolveFileConflicts(normalized, {
      autoSerialize: autoSerializeConflicts !== false,
    });
  }

  return {
    propose,
    replan,
  };
}

module.exports = {
  DEFAULT_MAX_PIECES,
  normalizeExpectedFilePath,
  pathsOverlap,
  extractExpectedFilesFromText,
  splitGoalIntoPieces,
  normalizePlanPieces,
  detectAndResolveFileConflicts,
  createTeamPlanner,
};
