"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { indexSymbols, INDEXABLE_EXTS } = require("./ast-symbol-index");
const { isCredentialPath } = require("../ai/tool-policy");
const { protectedPathFor } = require("../protected-paths");

const digest = value => createHash("sha256").update(value).digest("hex");
const skip = /^(?:\.git|node_modules|\.worktrees|bin|obj|dist|build|\.?venv)$/i;

function safeName(file) {
  return typeof file === "string" && file.length <= 300 && !/[\\:\x00-\x1f]/.test(file)
    && file.split("/").every(part => part && !skip.test(part) && !/[. ]$/.test(part) && !isCredentialPath(part));
}

function read(root, file) {
  if (!safeName(file) || !INDEXABLE_EXTS.has(path.extname(file))) return;
  const full = path.join(root, file);
  try {
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024 ||
        fs.realpathSync.native(full) !== full || protectedPathFor(full)) return;
    return fs.readFileSync(full, "utf8");
  } catch { return; }
}

function* walk(dir, prefix = "") {
  const handle = fs.opendirSync(dir);
  try {
    for (let entry; (entry = handle.readSync());) {
      const file = prefix + entry.name;
      if (!safeName(file)) continue;
      if (entry.isDirectory()) yield* walk(path.join(dir, entry.name), file + "/");
      else if (entry.isFile()) yield file;
    }
  } finally { handle.closeSync(); }
}

// Keep unresolved uses on disk so a new or removed definition also repairs
// incoming links from unchanged files. Only resolve unique or local names.
function createCodeGraph(workspace, cache = path.join(require("node:os").homedir(), ".mana", "graphs")) {
  const root = fs.realpathSync.native(workspace);
  fs.mkdirSync(cache, { recursive: true, mode: 0o700 });
  const db = new (require("better-sqlite3"))(path.join(cache, digest(root) + ".sqlite"));
  db.exec("PRAGMA cache_size=-2048; PRAGMA temp_store=FILE; PRAGMA foreign_keys=ON;");
  db.exec('CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, hash TEXT);' +
    'CREATE TABLE IF NOT EXISTS symbols(id INTEGER PRIMARY KEY,file TEXT REFERENCES files(path) ON DELETE CASCADE,name TEXT,kind TEXT,start_line INTEGER,end_line INTEGER,signature TEXT);' +
    'CREATE INDEX IF NOT EXISTS by_file ON symbols(file,name); CREATE INDEX IF NOT EXISTS by_name ON symbols(name);' +
    'CREATE TABLE IF NOT EXISTS uses(src_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,name TEXT,kind TEXT,PRIMARY KEY(src_id,name,kind));' +
    'CREATE TABLE IF NOT EXISTS edges(src_id INTEGER,dst_id INTEGER,kind TEXT,PRIMARY KEY(src_id,dst_id,kind));' +
    'CREATE INDEX IF NOT EXISTS incoming ON edges(dst_id);');
  const symbol = db.prepare("INSERT INTO symbols VALUES(NULL,?,?,?,?,?,?)");
  const use = db.prepare("INSERT OR IGNORE INTO uses VALUES(?,?,?)");
  const remove = db.prepare("DELETE FROM files WHERE path=?");
  const lookup = db.prepare("SELECT hash FROM files WHERE path=?");
  function parse(file, text) {
    const lines = text.split(/\r?\n/);
    const moduleId = symbol.run(file, file, "module", 1, lines.length, "").lastInsertRowid;
    const stack = [];
    if (lines.length > 8000 || lines.some(line => line.length > 4096)) return;
    const defs = indexSymbols(file, text);
    let next = 0;
    for (let i = 0; i < lines.length; i++) {
      while (stack.length && stack.at(-1).endLine <= i) stack.pop();
      const def = defs[next];
      let line = lines[i];
      if (def?.startLine === i + 1) {
        next++;
        def.id = symbol.run(file, def.name, def.kind, i + 1, def.endLine, line.trim().slice(0, 160)).lastInsertRowid;
        stack.push(def);
        const prefix = /\b(?:function|class|def|const|let|var)\s+/.exec(line);
        line = line.slice(line.indexOf(def.name, prefix ? prefix.index + prefix[0].length : 0) + def.name.length);
      }
      const src = stack.at(-1)?.id || moduleId;
      const imported = /^\s*(?:import\b|from\b|.*?\brequire\s*\()/.test(line);
      line = line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*|#.*$/g, " ");
      for (const match of line.matchAll(/[A-Za-z_$][\w$]*/g)) {
        const name = match[0];
        if (name.length > 120) continue;
        const kind = imported ? "imports" : /\bextends\s+$/.test(line.slice(0, match.index)) ? "extends"
          : /^\s*\(/.test(line.slice(match.index + name.length)) ? "calls" : "references";
        use.run(src, name, kind);
      }
    }
  }

  function git(...args) {
    return execFileSync("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd: root, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1024 * 1024,
    });
  }
  const refresh = db.transaction(() => {
    let files, head, delta;
    db.exec("CREATE TABLE IF NOT EXISTS baseline(head TEXT); CREATE TABLE IF NOT EXISTS dirty(path TEXT PRIMARY KEY)");
    const previous = db.prepare("SELECT head FROM baseline").get()?.head;
    try {
      // ls-files is relative to cwd, including when the workspace is a subtree.
      files = git("ls-files", "-co", "--exclude-standard", "-z").split("\0");
    } catch (error) {
      // Never bypass Git exclusions if enumeration failed in a checkout.
      for (let dir = root; ; dir = path.dirname(dir)) {
        if (fs.existsSync(path.join(dir, ".git"))) throw error;
        if (dir === path.dirname(dir)) break;
      }
      files = walk(root);
    }
    if (Array.isArray(files)) {
      try {
        head = git("rev-parse", "--verify", "HEAD").trim();
        const changed = ref => git("diff", "--relative", "--no-renames", "--no-ext-diff", "--no-textconv", "--name-only", "-z", ref).split("\0");
        const dirty = [...changed("HEAD"), ...git("ls-files", "-o", "--exclude-standard", "-z").split("\0")];
        // Previously dirty files may have reverted without appearing in today's diff.
        if (previous) delta = new Set([...dirty, ...changed(previous), ...db.prepare("SELECT path FROM dirty").all().map(r => r.path)]);
        db.exec("DELETE FROM dirty");
        const mark = db.prepare("INSERT OR IGNORE INTO dirty VALUES(?)");
        for (const file of dirty) if (file) mark.run(file);
      } catch { head = delta = undefined; } // unborn HEAD or rewritten history
    }
    db.exec("DELETE FROM baseline");
    if (head) db.prepare("INSERT INTO baseline VALUES(?)").run(head);
    db.exec("CREATE TEMP TABLE IF NOT EXISTS seen(path TEXT PRIMARY KEY); DELETE FROM seen");
    const seen = db.prepare("INSERT OR IGNORE INTO seen VALUES(?)");
    let changed = 0;
    for (const file of files) {
      if (delta && !delta.has(file) && lookup.get(file)) {
        seen.run(file);
        continue;
      }
      const text = read(root, file);
      if (text == null || !seen.run(file).changes) continue;
      const hash = digest(text);
      if (lookup.get(file)?.hash === hash) continue;
      remove.run(file);
      db.prepare("INSERT INTO files VALUES(?,?)").run(file, hash);
      parse(file, text);
      changed++;
    }
    changed += db.prepare("DELETE FROM files WHERE path NOT IN (SELECT path FROM seen)").run().changes;
    if (changed) db.exec("DELETE FROM edges; INSERT INTO edges " +
      "SELECT u.src_id, coalesce(l.id,g.id), u.kind FROM uses u JOIN symbols s ON s.id=u.src_id " +
      "LEFT JOIN (SELECT file,name,min(id) id FROM symbols GROUP BY file,name HAVING count(*)=1) l ON l.file=s.file AND l.name=u.name " +
      "LEFT JOIN (SELECT name,min(id) id FROM symbols GROUP BY name HAVING count(*)=1) g ON g.name=u.name " +
      "WHERE coalesce(l.id,g.id) IS NOT NULL");
    return changed;
  });

  function query(mode, { symbol, file } = {}) {
    if (typeof symbol !== "string" || !symbol.trim() || symbol.length > 120 || (file != null && !safeName(file))) throw Error("Invalid graph query");
    refresh();
    const queue = db.prepare("SELECT id FROM symbols WHERE name=? AND (? IS NULL OR file=?) LIMIT 31").all(symbol, file ?? null, file ?? null);
    const visited = new Set(queue.map(row => row.id));
    const [from, to] = mode === "callees" ? ["src_id", "dst_id"] : ["dst_id", "src_id"];
    const blast = mode === "blast_radius";
    const adjacent = db.prepare("SELECT s.id,s.file,s.name,s.start_line,e.kind FROM edges e JOIN symbols s ON s.id=e." + to +
      " WHERE e." + from + "=?" + (blast ? "" : " AND e.kind='calls'"));
    const results = [];
    const truncated = queue.length > 30;
    queue.splice(30);
    for (const { id, depth = 0 } of queue) {
      // Traversal below adds newly reached nodes to the same work list.
      // Stream until the first excess distinct result, even across cycles
      // and multiple edge kinds connecting the same pair of symbols.
      for (const row of adjacent.iterate(id)) {
        if (blast && visited.has(row.id)) continue;
        if (results.length === 30) return { results, truncated: true };
        results.push({ ...row, depth: depth + 1 });
        visited.add(row.id);
        if (blast && depth < 3) queue.push({ id: row.id, depth: depth + 1 });
      }
    }
    return { results, truncated };
  }
  // One snapshot per attempt. Prefer explicit identifiers over file hints.
  function discovery(issue) {
    const terms = [...new Set(issue.match(/[A-Za-z_$][\w$]{2,119}/g) || [])].slice(0, 48);
    const paths = [...new Set(issue.match(/[\w./-]+\.\w+\b/g) || [])].filter(safeName).slice(0, 8);
    if (!terms.length && !paths.length) return "";
    refresh();
    const hits = new Map();
    for (const [column, values] of [["name", terms], ["file", paths]]) {
      const find = db.prepare("SELECT id,name,file,start_line,end_line FROM symbols WHERE " + column +
        "=? AND kind!='module' ORDER BY file,start_line LIMIT 4");
      for (const value of values) {
        for (const row of find.all(value)) {
          hits.set(row.id, { ...row, score: (terms.includes(row.name) ? 2 : 0) + Number(paths.includes(row.file)) });
        }
      }
    }
    const label = row => row.name + " " + row.file + ":" + row.start_line + "-" + row.end_line;
    const neighbors = (from, to) => db.prepare("SELECT s.name,s.file,s.start_line,s.end_line FROM edges e " +
      "JOIN symbols s ON s.id=e." + to + " WHERE e." + from + "=? AND e.kind='calls' ORDER BY s.file,s.start_line LIMIT 2");
    const callers = neighbors("dst_id", "src_id");
    const callees = neighbors("src_id", "dst_id");
    return [...hits.values()].sort((a, b) => b.score - a.score).slice(0, 4).map(row =>
      label(row) + " | callers: " + (callers.all(row.id).map(label).join(", ") || "-") +
      " | callees: " + (callees.all(row.id).map(label).join(", ") || "-")
    ).join("\n").slice(0, 1400);
  }
  return { refresh, query, discovery, close: () => db.close() };
}

module.exports = { createCodeGraph };
