// #491: mid-task handoff. A running loop (self-work's coding loop, a Deep
// Research job) calls wait() between steps; while paused it holds there, so
// the user can step in and do part of the work by hand. resume(note) lets it
// go on, and wait() hands back every note given since, for the loop to read
// before its next step. release() frees a waiting loop without a note (stop).
function createPauseGate() {
  let paused = false;
  let handedOver = false;
  const waiters = [];
  let pausedSince = null;
  let pausedMs = 0;
  const notes = [];
  const wake = () => {
    if (pausedSince !== null) pausedMs += Date.now() - pausedSince;
    pausedSince = null;
    paused = false;
    waiters.splice(0).forEach((fn) => fn());
  };
  return {
    get paused() {
      return paused;
    },
    // Time spent paused so far, so a loop's own time limit can leave it out.
    pausedMs: () => pausedMs + (pausedSince === null ? 0 : Date.now() - pausedSince),
    pause() {
      if (paused) return false;
      paused = true;
      handedOver = true;
      pausedSince = Date.now();
      return true;
    },
    resume(note) {
      if (!paused) return false;
      const text = String(note ?? "").trim();
      if (text) notes.push(text.slice(0, 4000));
      wake();
      return true;
    },
    release: wake,
    // null when there was no pause since the last wait(); otherwise the
    // notes given since ("" for none), as the handoff may have changed files.
    async wait() {
      if (paused) await new Promise((resolve) => waiters.push(resolve));
      if (!handedOver) return null;
      handedOver = false;
      return notes.splice(0).join("\n\n");
    },
  };
}

// What a coding loop is told when it goes on after a handoff.
function handoffMessage(note, who = "The user") {
  return `[${who} paused you mid-task and took over for a while. Files may have changed since you last read them, so read a file again before you edit it.${note ? `\nTheir note: ${note}` : ""}]`;
}

module.exports = { createPauseGate, handoffMessage };
