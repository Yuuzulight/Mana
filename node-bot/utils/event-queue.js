const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const Database = require("better-sqlite3");

// Durable, at-least-once wakeups. Payloads stay in their owning stores so
// cancellation, privacy and delivery policies still apply after a restart.
function createEventQueue({ dbPath = path.join(process.env.MANA_ACP_MEMORY_DIR ||
  path.join(__dirname, "..", "data", "acp-memory"), "events.db"),
  now = Date.now, leaseMs = 600000, retryMs = 30000 } = {}) {
  function duration(n) {
    if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError("Expected positive milliseconds");
    return n;
  }
  duration(leaseMs);
  duration(retryMs);
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  const timers = new Set();
  try {
    db.pragma("journal_mode = WAL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        channel TEXT NOT NULL, name TEXT NOT NULL, due INTEGER NOT NULL,
        period INTEGER NOT NULL, token TEXT, expires INTEGER, again INTEGER DEFAULT 0,
        PRIMARY KEY(channel, name)
      )
    `);
    const insert = db.prepare(`INSERT INTO events(channel,name,due,period) VALUES(?,?,?,?)
      ON CONFLICT(channel,name) DO UPDATE SET
        again = CASE WHEN events.token IS NOT NULL AND excluded.period=0 THEN 1 ELSE events.again END,
        due = CASE WHEN events.period <> excluded.period THEN excluded.due ELSE events.due END,
        period = excluded.period`);
    const claim = db.prepare(`UPDATE events SET token=?, expires=?, again=0
      WHERE channel=? AND name=? AND due<=? AND (token IS NULL OR expires<=?) RETURNING due,period`);
    const remove = db.prepare("DELETE FROM events WHERE channel=? AND name=? AND token=? AND again=0 AND period=0");
    const release = db.prepare("UPDATE events SET due=?, token=NULL, expires=NULL WHERE channel=? AND name=? AND token=?");
    const renew = db.prepare("UPDATE events SET expires=? WHERE channel=? AND name=? AND token=?");

    // Re-observing the same idle period after restart is not a new event.
    // Preserve both the retry deadline and any live consumer's lease.
    const ensure = db.prepare("INSERT INTO events(channel,name,due,period) VALUES(?,?,?,0) ON CONFLICT DO NOTHING");
    function ensurePending(channel, name) {
      validate(channel, name);
      ensure.run(channel, name, now());
    }

    function validate(channel, name) {
      if (!["inbox", "outbox"].includes(channel) || typeof name !== "string" || !name) throw new TypeError("Invalid event");
    }

    function enqueue(channel, name, period = 0) {
      validate(channel, name);
      if (period !== 0) duration(period);
      insert.run(channel, name, now() + period, period);
    }

    async function run(channel, name, handler, paused = false) {
      if (paused) return false;
      const token = randomUUID();
      const key = [channel, name, token];
      const t = now();
      const row = claim.get(token, t + leaseMs, channel, name, t, t);
      if (!row) return false;
      const heartbeat = setInterval(() => {
        try { renew.run(now() + leaseMs, ...key); }
        catch (e) { console.warn("Event lease renewal failed", e.message); }
      }, Math.max(1, Math.floor(leaseMs / 3))).unref();
      timers.add(heartbeat);
      try {
        await handler();
        if (db.open && !remove.run(...key).changes) {
          const end = now();
          // Skip all missed slots, including time spent in the handler.
          const next = row.period ? row.due + (Math.floor(Math.max(0, end - row.due) / row.period) + 1) * row.period : end;
          release.run(next, ...key);
        }
        return true;
      } catch (error) {
        if (db.open) release.run(now() + retryMs, ...key);
        throw error;
      } finally {
        clearInterval(heartbeat);
        timers.delete(heartbeat);
      }
    }

    function every(name, ms, handler, paused = () => false) {
      enqueue("outbox", name, duration(ms));
      const tick = () => run("outbox", name, handler, paused()).catch(e => console.warn(name, e.message));
      const timer = setInterval(tick, Math.min(ms, 30000)).unref();
      timers.add(timer);
      setImmediate(() => { if (timers.has(timer)) tick(); }).unref();
      return () => { clearInterval(timer); timers.delete(timer); };
    }

    function close() {
      for (const timer of timers) clearInterval(timer);
      timers.clear();
      if (db.open) db.close();
    }
    const cancelPending = db.prepare("DELETE FROM events WHERE channel=? AND name=? AND period=0");
    function cancel(channel, name) {
      cancelPending.run(channel, name);
    }
    return { enqueue, ensurePending, run, every, cancel, close };
  } catch (error) {
    db.close();
    throw error;
  }
}
module.exports = { createEventQueue };
