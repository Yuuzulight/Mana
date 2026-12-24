"use strict";

// Owner-managed, outside the checkout. Only the derived index and watermark
// are written by maintenance. A project shares its prefix across worktrees.
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

const NOTE = "coding__read_project_note";
const schema = {
  type: "function",
  function: {
    name: NOTE, description: "Read a project note by topic from the project index.",
    parameters: { type: "object", properties: { topic: { type: "string" } }, required: ["topic"] },
  },
};
const valid = topic => typeof topic === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(topic)
  && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(topic);

function createProjectCodingMemory(repoRoot = path.join(__dirname, "../.."), base = path.join(require("node:os").homedir(), ".mana", "projects")) {
  const key = createHash("sha256").update(path.resolve(repoRoot)).digest("hex");
  const dir = path.resolve(base, key);
  const notes = path.join(dir, "notes");

  function checked(file, directory = false) {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (fs.realpathSync.native(file) !== file ||
        !(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1 && stat.size <= 65536)) {
      throw Error("Unsafe or oversized project memory");
    }
    return stat;
  }

  function read(file) {
    return checked(file) ? fs.readFileSync(file, "utf8") : "";
  }

  function prefix() {
    try {
      const instructions = read(path.join(dir, "instructions.md")).trim().slice(0, 1500);
      const index = read(path.join(dir, "index.md")).split(/\r?\n/).filter(Boolean)
        .slice(0, 24).map(line => line.slice(0, 120)).join("\n");
      return (instructions ? "\n\nProject instructions\n" + instructions : "") +
        (index ? "\n\nProject notes (use " + NOTE + " for details)\n" + index : "");
    } catch { return ""; }
  }

  function execute({ topic } = {}) {
    try {
      if (valid(topic)) {
        const content = read(path.join(notes, topic + ".md"));
        if (content) return JSON.stringify({ status: "ok", content: content.slice(0, 8000), truncated: content.length > 8000 });
      }
    } catch { /* Do not disclose the host path. */ }
    return JSON.stringify({ status: "error", error: "Invalid or unavailable project note" });
  }

  function publish(file, text) {
    checked(file);
    const tmp = path.join(dir, randomUUID() + ".tmp");
    fs.writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    try { fs.renameSync(tmp, file); }
    finally { fs.rmSync(tmp, { force: true }); }
  }

  function dream({ now, deferred = () => false } = {}) {
    if (deferred() || !checked(dir, true) || !checked(notes, true)) return;
    const watermark = path.join(dir, ".last-dream");
    const index = path.join(dir, "index.md");
    const topics = fs.readdirSync(notes).filter(name => name.endsWith(".md") && valid(name.slice(0, -3))).sort();
    if (topics.length > 128) throw Error("Too many project notes");
    const previous = read(watermark);
    // A failed first watermark write can leave an index after the last note is removed.
    if (!topics.length && !previous && !checked(index)) return;
    // Include removals and backdated copies. A quiet pass reads no note bodies.
    const snapshot = createHash("sha256");
    for (const name of topics) {
      const { size, mtimeMs, ctimeMs } = checked(path.join(notes, name));
      snapshot.update(JSON.stringify([name, size, mtimeMs, ctimeMs]));
    }
    const digest = snapshot.digest("hex");
    // Index publication may have succeeded while watermark publication failed.
    // Validate both sides even if the inputs have since reverted.
    const indexHash = text => createHash("sha256").update(text).digest("hex");
    const [inputs, published] = previous.split("\n");
    if (inputs === digest && published && checked(index) && indexHash(read(index)) === published) return;
    const lines = [];
    for (const name of topics) {
      if (deferred()) return;
      const summary = read(path.join(notes, name)).split(/\r?\n/).map(s => s.trim()).find(Boolean) || "";
      lines.push((name.slice(0, -3) + " — " + summary.replace(/^#+\s*/, "")).slice(0, 120));
    }
    if (deferred()) return;
    const content = lines.join("\n") + "\n";
    publish(index, content);
    publish(watermark, [digest, indexHash(content), now || new Date().toISOString()].join("\n"));
    return { notes: lines.length };
  }
  return { dir, prefix, execute, dream };
}

module.exports = { createProjectCodingMemory, NOTE, schema };
