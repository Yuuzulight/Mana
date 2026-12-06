// Voice barge-in: talking over Mana mid-reply. The client stops playback;
// the backend classifies what was said (utils/barge-in-classifier.js) so
// the reply is resumed, dropped, amended or answered. The interruption is
// then a turn like any other: it shows up in session memory, and with
// stream-safe on, a barge-in after the lock is kept while what came before
// the lock is not.
//
// Note: today the stored assistant turn is the reply as generated, not cut
// to what was spoken before the interruption; this trace records that as
// it is, so a change to it shows up here.
const { classifyBargeIn } = require("../../../utils/barge-in-classifier");

module.exports = {
  description: "Voice barge-in: interruptions classified, recorded as turns, and kept across the stream-safe lock",
  async run(world) {
    const { store, gate } = world;
    const interruptions = [
      "no wait, the other file",
      "uh huh",
      // Transcribed as two words ("mm", "hmm"), this misses the "mhm"
      // backchannel keyword and falls through to unclassified.
      "mm-hmm",
      "stop, that's wrong",
      "what time is it?",
      "",
    ];
    world.record("interruptions classified", {
      classified: interruptions.map((text) => ({ text, ...classifyBargeIn(text) })),
    });

    await store.appendTurn({
      sessionId: "voice",
      user: "Read me the build log from the first file.",
      assistant: "The first file's build log says the compile step took 41 seconds, then the tests",
    });
    world.tick(2_000);
    await store.appendTurn({
      sessionId: "voice",
      user: "no wait, the other file",
      assistant: "Got it -- the second file's log says the build passed in 12 seconds.",
    });
    world.tick(60_000);
    world.record("an amend barge-in is the next turn in session memory", {
      prompt: await world.promptFor("voice", "And the tests?"),
    });

    gate.setSignal("screen share", true);
    world.tick(60_000);
    await store.appendTurn({
      sessionId: "voice",
      user: "stop, that's wrong",
      assistant: "Sorry -- stopping there.",
    });
    world.tick(60_000);
    world.record("a barge-in after the stream-safe lock is kept, earlier turns are not", {
      gate: world.gateState(),
      classified: classifyBargeIn("stop, that's wrong"),
      prompt: await world.promptFor("voice", "Okay, try again."),
    });

    gate.setSignal("screen share", false);
    world.record("screen share ended: private again", { gate: world.gateState() });
  },
};
