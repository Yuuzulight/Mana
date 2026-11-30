// #1569: report a long job started outside Mana (a benchmark, a merge
// watcher) to her task list, so it shows as a live card in the Tasks rail
// and she can pin it in chat.
//
//   const { startManaTask } = require("./mana-task");
//   const task = await startManaTask({ title: "Arcana gate", total: 56, unit: "jobs" });
//   await task.update({ done: 3, currentAction: "wikipedia - search" });
//   await task.finish("56 of 56 passed");   // or task.fail("3 jobs failed")
//
// Mana: MANA_URL (default http://127.0.0.1:5005), key: ADMIN_TOKEN. It never
// throws or slows the job down: with Mana off, reports just go nowhere.
// With cancellable: true the card offers Stop, and task.cancelRequested
// turns true on the next update; the job decides how to stop.
const BASE = (process.env.MANA_URL || "http://127.0.0.1:5005").replace(/\/+$/, "");
const HEADERS = { "Content-Type": "application/json", ...(process.env.ADMIN_TOKEN ? { "x-admin-token": process.env.ADMIN_TOKEN } : {}) };

async function post(id, body) {
  try {
    const res = await fetch(`${BASE}/background-tasks/external/${encodeURIComponent(id)}`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

async function startManaTask({ title, total, unit, steps, cancellable = false, id = `${process.pid}-${Date.now().toString(36)}` }) {
  // Title and pid go with every report, so a restarted backend picks the job
  // up again, and a crashed job shows as failed rather than running forever.
  const base = { title, pid: process.pid, cancellable };
  const task = {
    id,
    cancelRequested: false,
    // { done } is shorthand for progress against the total given at start.
    async update({ done, ...fields } = {}) {
      const progress = Number.isFinite(done) && total ? { progress: { done, total, unit } } : {};
      const res = await post(id, { ...base, ...progress, ...fields });
      if (res?.cancelRequested) task.cancelRequested = true;
      return task.cancelRequested;
    },
    finish: (detail) => task.update({ status: "done", detail }),
    fail: (detail) => task.update({ status: "failed", detail }),
  };
  await task.update({ status: "running", ...(total ? { done: 0 } : {}), ...(steps ? { steps } : {}) });
  return task;
}

module.exports = { startManaTask };
