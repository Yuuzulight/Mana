const fs = require("node:fs");
const path = require("node:path");
const Database = require("better-sqlite3");

const DRAFT_APPROVAL = "self-work-draft-pr";
const ACTIVE = "'awaiting', 'approved', 'creating'";

function githubRepository(url) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9-]+\/[a-z0-9._-]+?)(?:\.git)?\/?$/i.exec(url);
  if (!match || /\/\.{1,2}$/.test(match[1])) throw new Error("Self-work requires one GitHub origin repository.");
  return match[1].toLowerCase();
}

function matchesDraft(pr, draft) {
  return pr?.draft === true
    && pr.head?.sha === draft.commit
    && pr.head?.ref === draft.branch
    && pr.head?.repo?.full_name?.toLowerCase() === draft.repository
    && pr.base?.ref === draft.base
    && pr.base?.repo?.full_name?.toLowerCase() === draft.repository
    && new RegExp(`^https://github\\.com/${draft.repository.replaceAll(".", "\\.")}/pull/\\d+$`, "i").test(pr.html_url);
}

function createDraftStore(dbPath = ":memory:") {
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  // The creation claim must reach disk before an external PR request goes out.
  db.pragma("synchronous = FULL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS self_work_drafts (
      id TEXT PRIMARY KEY,
      issue INTEGER NOT NULL,
      phase TEXT NOT NULL,
      intent TEXT NOT NULL,
      result TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS one_active_self_work_draft
      ON self_work_drafts ((1)) WHERE phase IN (${ACTIVE});
  `);
  const insert = db.prepare("INSERT INTO self_work_drafts (id, issue, phase, intent) VALUES (?, ?, 'awaiting', ?)");
  const read = db.prepare("SELECT * FROM self_work_drafts WHERE id = ?");
  const active = db.prepare(`SELECT * FROM self_work_drafts WHERE phase IN (${ACTIVE})`);
  const latest = db.prepare("SELECT * FROM self_work_drafts ORDER BY rowid DESC LIMIT 1");
  const latestForIssue = db.prepare("SELECT phase FROM self_work_drafts WHERE issue = ? ORDER BY rowid DESC LIMIT 1");
  const unresolved = db.prepare("SELECT * FROM self_work_drafts WHERE issue = ? AND phase = 'needs-review' ORDER BY rowid DESC LIMIT 1");
  const update = db.prepare("UPDATE self_work_drafts SET phase = ?, result = ? WHERE id = ? AND phase = ?");
  const decode = (row) => row ? { ...JSON.parse(row.intent), phase: row.phase, result: row.result && JSON.parse(row.result) } : null;

  return {
    insert(intent) {
      insert.run(intent.id, intent.issue, JSON.stringify(intent));
    },
    read: (id) => decode(read.get(id)),
    current: () => decode(active.get() || latest.get()),
    unresolved: (issue) => decode(unresolved.get(issue)),
    wasStopped: (issue) => ["denied", "stopped"].includes(latestForIssue.get(issue)?.phase),
    advance(id, from, to, result = null) {
      return update.run(to, JSON.stringify(result), id, from).changes === 1;
    },
  };
}

module.exports = { createDraftStore, DRAFT_APPROVAL, githubRepository, matchesDraft };
