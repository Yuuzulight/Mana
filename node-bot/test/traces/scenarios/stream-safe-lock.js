// The mid-session lock: OBS starts partway through a conversation. From
// then on only what was said since the gate engaged reaches the prompt --
// the earlier turns and the rolling summary that folds them in stay out --
// until stream-safe turns off again. Also: a fact said on stream defaults
// to public, and a "private" override holds until a new capture app starts.
module.exports = {
  description: "Mid-session stream-safe lock: OBS starts mid-conversation, earlier turns leave the prompt",
  async run(world) {
    const { store, gate } = world;
    await store.appendTurn({
      sessionId: "evening",
      user: "I had a rough therapy session today, can we just chat?",
      assistant: "Of course. I'm here -- what would help right now?",
    });
    world.tick(5 * 60_000);
    await store.appendTurn({
      sessionId: "evening",
      user: "Maybe help me plan the stream later tonight.",
      assistant: "Sure! What game are you thinking of streaming?",
    });
    world.tick(60_000);
    world.record("before the stream: the whole conversation is in memory", {
      gate: world.gateState(),
      prompt: await world.promptFor("evening", "Let's do Celeste."),
    });

    world.tick(60_000);
    await world.setRunning(["explorer.exe", "obs64.exe"]);
    world.record("OBS starts: stream-safe engages", { gate: world.gateState() });

    world.tick(60_000);
    world.record("right after the lock: earlier turns and summary are out", {
      prompt: await world.promptFor("evening", "Okay chat, we're live!"),
    });

    await store.appendTurn({
      sessionId: "evening",
      user: "Okay chat, we're live! Today we're playing Celeste.",
      assistant: "Hi everyone! Let's climb that mountain.",
    });
    store.rememberFact({
      key: "stream schedule",
      text: "Streams Celeste on Friday evenings.",
      origin: { kind: "user_stated" },
      source: "human",
    });
    world.tick(60_000);
    world.record("on stream: only what was said since the lock; a fact said on stream is public", {
      factVisibility: store.listFacts().find((f) => f.key === "stream schedule")?.visibility,
      prompt: await world.promptFor("evening", "When do I usually stream Celeste?"),
    });

    gate.setMode("private");
    world.tick(60_000);
    world.record("switched off by hand while OBS runs: full memory again", {
      gate: world.gateState(),
      prompt: await world.promptFor("evening", "Back to just us."),
    });

    await world.setRunning(["explorer.exe", "obs64.exe", "streamlabs desktop.exe"]);
    world.tick(60_000);
    world.record("a new capture app starts: the override drops, stream-safe re-engages", {
      gate: world.gateState(),
      prompt: await world.promptFor("evening", "Streamlabs is up too."),
    });

    await world.setRunning(["explorer.exe"]);
    world.tick(60_000);
    world.record("capture apps closed: private, everything back", {
      gate: world.gateState(),
      prompt: await world.promptFor("evening", "Stream's over, how was it?"),
    });
  },
};
