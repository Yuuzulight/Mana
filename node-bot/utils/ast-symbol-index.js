"use strict";

// Wave 1B #30: Agentless Hierarchical Symbol Localization.
// Zero-dependency deterministic AST/structural symbol indexer for JS/TS/C#/Python
// returning 1-based startLine/endLine ranges for functions, classes, methods, and exports.

const fs = require("node:fs");
const path = require("node:path");

const SKIP_DIRS = new Set(["node_modules", ".git", ".worktrees", "bin", "obj", "dist", "build", ".venv", "venv"]);
const INDEXABLE_EXTS = new Set([".js", ".cjs", ".mjs", ".ts", ".tsx", ".jsx", ".cs", ".py"]);

function findBlockEndLine(lines, startIdx) {
  let depth = 0;
  let seenOpen = false;
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i];
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (ch === "{") {
        depth += 1;
        seenOpen = true;
      } else if (ch === "}") {
        depth -= 1;
        if (seenOpen && depth <= 0) return i + 1;
      }
    }
  }
  return Math.min(lines.length, startIdx + 1);
}

function indexSymbols(filePath, content) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  const lines = String(content || "").split(/\r?\n/);
  const symbols = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    let m;

    if ([".js", ".cjs", ".mjs", ".ts", ".tsx", ".jsx"].includes(ext)) {
      if ((m = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(line))) {
        symbols.push({ name: m[1], kind: "function", startLine: lineNo, endLine: findBlockEndLine(lines, i) });
      } else if ((m = /^\s*(?:export\s+(?:default\s+)?)?class\s+([A-Za-z_$][\w$]*)\b/.exec(line))) {
        symbols.push({ name: m[1], kind: "class", startLine: lineNo, endLine: findBlockEndLine(lines, i) });
      } else if ((m = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(line))) {
        symbols.push({ name: m[1], kind: "function", startLine: lineNo, endLine: findBlockEndLine(lines, i) });
      }
    } else if (ext === ".cs") {
      if ((m = /^\s*(?:public|internal|private|protected|sealed|abstract|static|partial|\s)*(?:class|struct|record|interface)\s+([A-Za-z_][\w]*)/.exec(line))) {
        symbols.push({ name: m[1], kind: "type", startLine: lineNo, endLine: findBlockEndLine(lines, i) });
      } else if ((m = /^\s*(?:public|internal|private|protected|static|virtual|override|async|sealed|\s)+[\w<>\[\]?]+\s+([A-Za-z_][\w]*)\s*\([^;]*$/.exec(line))) {
        if (!["if", "for", "while", "switch", "catch", "using"].includes(m[1])) {
          symbols.push({ name: m[1], kind: "method", startLine: lineNo, endLine: findBlockEndLine(lines, i) });
        }
      }
    } else if (ext === ".py") {
      if ((m = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/.exec(line))) {
        const indent = m[1].length;
        let end = lineNo;
        for (let k = i + 1; k < lines.length; k += 1) {
          const t = lines[k];
          if (!t.trim()) continue;
          const nextIndent = t.length - t.trimStart().length;
          if (nextIndent <= indent) break;
          end = k + 1;
        }
        symbols.push({ name: m[2], kind: "function", startLine: lineNo, endLine: end });
      } else if ((m = /^(\s*)class\s+([A-Za-z_][\w]*)\b/.exec(line))) {
        symbols.push({ name: m[2], kind: "class", startLine: lineNo, endLine: lineNo });
      }
    }
  }

  return symbols;
}

function searchSymbols(rootDir, query, { maxResults = 30, maxFiles = 1000 } = {}) {
  const q = String(query || "").trim().toLowerCase();
  if (!q || !rootDir || !fs.existsSync(rootDir)) return [];

  const results = [];
  const stack = [path.resolve(rootDir)];
  let scanned = 0;

  while (stack.length && scanned < maxFiles && results.length < maxResults) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= maxResults) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(full);
        continue;
      }
      if (!INDEXABLE_EXTS.has(path.extname(entry.name).toLowerCase())) continue;
      scanned += 1;
      let content;
      try {
        content = fs.readFileSync(full, "utf8");
      } catch {
        continue;
      }
      if (!content.toLowerCase().includes(q)) continue;
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      for (const sym of indexSymbols(full, content)) {
        if (sym.name.toLowerCase().includes(q)) {
          results.push({ path: rel, ...sym });
          if (results.length >= maxResults) break;
        }
      }
    }
  }
  return results;
}

module.exports = {
  indexSymbols,
  searchSymbols,
  INDEXABLE_EXTS,
};
