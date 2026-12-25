const assert = require("node:assert/strict");
const test = require("node:test");

const { computeNGramSimilarity, createRutDetector } = require("../rut-detection");

test("computeNGramSimilarity scores identical text as 1 and unrelated text near 0", () => {
  assert.equal(computeNGramSimilarity("the quick brown fox jumps", "the quick brown fox jumps"), 1);
  assert.equal(computeNGramSimilarity("the quick brown fox", "completely different words entirely"), 0);
});

test("computeNGramSimilarity falls back to unigram overlap for very short text", () => {
  assert.ok(computeNGramSimilarity("hi there", "hi there") > 0);
});

test("computeNGramSimilarity is symmetric and handles empty input", () => {
  assert.equal(computeNGramSimilarity("", "something"), 0);
  assert.equal(computeNGramSimilarity("something", ""), 0);
  const a = computeNGramSimilarity("one two three four", "two three four five");
  const b = computeNGramSimilarity("two three four five", "one two three four");
  assert.equal(a, b);
});

test("checkReply flags a candidate highly similar to a recent reply as a rut", () => {
  const detector = createRutDetector({ similarityThreshold: 0.5 });
  const recent = ["I'd say that's a great question to explore further together!"];
  const result = detector.checkReply(
    "s1",
    "I'd say that's a great question to explore further together!",
    recent,
  );
  assert.equal(result.isRut, true);
  assert.equal(result.similarity, 1);
});

test("checkReply does not flag a genuinely different reply", () => {
  const detector = createRutDetector({ similarityThreshold: 0.5 });
  const recent = ["The weather today is sunny with a light breeze."];
  const result = detector.checkReply("s1", "Let's talk about your project deadline instead.", recent);
  assert.equal(result.isRut, false);
});

test("checkReply excludes trivially short replies and exact acknowledgements", () => {
  const detector = createRutDetector({ minMessageLength: 15 });
  const recent = ["okay", "yeah", "sure thing"];
  assert.equal(detector.checkReply("s1", "okay", recent).isRut, false);
  assert.equal(detector.checkReply("s1", "yeah", recent).isRut, false);
});

test("checkReply only compares against the configured lookback window", () => {
  const detector = createRutDetector({ lookback: 2, similarityThreshold: 0.5 });
  const recent = [
    "this exact phrase should be too old to matter for the lookback window",
    "a totally different filler reply here",
    "another totally different filler reply",
  ];
  const result = detector.checkReply(
    "s1",
    "this exact phrase should be too old to matter for the lookback window",
    recent,
  );
  assert.equal(result.isRut, false);
});

test("an intervention starts a cooldown that suppresses the next N checks", () => {
  const detector = createRutDetector({ similarityThreshold: 0.5, cooldownReplies: 2 });
  const recent = ["a familiar repeated sentence about the weather outside today"];
  const repeated = "a familiar repeated sentence about the weather outside today";

  const first = detector.checkReply("s1", repeated, recent);
  assert.equal(first.isRut, true);
  detector.recordIntervention("s1");

  const second = detector.checkReply("s1", repeated, recent);
  assert.equal(second.onCooldown, true);
  assert.equal(second.isRut, false);

  const third = detector.checkReply("s1", repeated, recent);
  assert.equal(third.onCooldown, true);

  const fourth = detector.checkReply("s1", repeated, recent);
  assert.equal(fourth.onCooldown, false);
  assert.equal(fourth.isRut, true);
});

test("cooldown is tracked per session, not globally", () => {
  const detector = createRutDetector({ similarityThreshold: 0.5, cooldownReplies: 5 });
  const recent = ["a repeated phrase about the ongoing weather situation outside"];
  const repeated = "a repeated phrase about the ongoing weather situation outside";

  detector.checkReply("session-a", repeated, recent);
  detector.recordIntervention("session-a");

  const otherSession = detector.checkReply("session-b", repeated, recent);
  assert.equal(otherSession.onCooldown, false);
  assert.equal(otherSession.isRut, true);
});

test("pickLeastRepetitive keeps the judge's pick when it isn't a rut", () => {
  const detector = createRutDetector({ similarityThreshold: 0.5 });
  const candidates = ["a fresh and different answer entirely", "another unique take on things"];
  const result = detector.pickLeastRepetitive("s1", candidates, 0, ["something else from before"]);
  assert.equal(result.switched, false);
  assert.equal(result.content, candidates[0]);
});

test("pickLeastRepetitive switches to a less-repetitive already-generated candidate", () => {
  const detector = createRutDetector({ similarityThreshold: 0.5 });
  const repeated = "I think that's a wonderful idea, let's explore it together";
  const candidates = [repeated, "Honestly, I'd take a completely different approach here"];
  const result = detector.pickLeastRepetitive("s1", candidates, 0, [repeated]);
  assert.equal(result.switched, true);
  assert.equal(result.index, 1);
  assert.equal(result.content, candidates[1]);
});

test("pickLeastRepetitive reports needsRegeneration when every candidate is a rut", () => {
  const detector = createRutDetector({ similarityThreshold: 0.5 });
  const repeated = "I think that's a wonderful idea, let's explore it together";
  const candidates = [repeated, repeated];
  const result = detector.pickLeastRepetitive("s1", candidates, 0, [repeated]);
  assert.equal(result.needsRegeneration, true);
  assert.equal(result.switched, false);
});

test("pickLeastRepetitive respects cooldown the same way checkReply does", () => {
  const detector = createRutDetector({ similarityThreshold: 0.5, cooldownReplies: 1 });
  detector.recordIntervention("s1");
  const candidates = ["anything", "anything else"];
  const result = detector.pickLeastRepetitive("s1", candidates, 0, []);
  assert.equal(result.onCooldown, true);
  assert.equal(result.content, candidates[0]);
});

test("isExcluded treats configured exclude keywords case-insensitively", () => {
  const detector = createRutDetector({ excludeKeywords: ["Nice"] });
  assert.equal(detector.isExcluded("nice"), true);
  assert.equal(detector.isExcluded("NICE"), true);
  assert.equal(detector.isExcluded("nice work on that"), false);
});

const openings = [
  "Here is the plan. Pack a sweater for cold evenings.",
  "Here is the plan. Reserve tickets before Friday morning.",
];
const draft = "HERE, is the plan! Start by measuring your kitchen cabinets.";
const questions = [
  "We can walk along the river. Which sounds better?",
  "Pears are sweeter than apples. Which sounds better?",
];

test("varied replies and one shared opening do not trigger a retry", () => {
  const detector = createRutDetector();
  assert.equal(detector.checkReply("a", draft, questions).isRut, false);
  assert.equal(detector.checkReply("a", draft, openings.slice(1)).isRut, false);
});

test("third normalized opening triggers a deterministic bounded hint despite low overlap", () => {
  const detector = createRutDetector();
  const check = () => detector.checkReply("a", draft, Object.freeze(openings));
  const result = check();
  assert.ok(result.similarity < 0.5);
  assert.equal(result.isRut, true);
  assert.match(result.nudge, /opening/);
  assert.ok(result.nudge.length < 120);
  assert.deepEqual(check(), result);
});

test("closing question repeats across different answers but statements do not count", () => {
  const detector = createRutDetector();
  const text = "Both buses run hourly. WHICH sounds better";
  const result = detector.checkReply("a", text + "?", questions);
  assert.equal(result.isRut, true);
  assert.match(result.nudge, /closing question/);
  assert.equal(detector.checkReply("a", text + ".", questions).isRut, false);
});

test("near duplicate with changed start still trips trigram threshold", () => {
  const detector = createRutDetector();
  const body = " the first train leaves the north station just before sunrise every weekday";
  const result = detector.checkReply("a", "Today" + body, ["Normally" + body]);
  assert.ok(result.similarity > 0.5 && result.similarity < 1);
  assert.equal(result.isRut, true);
});

test("short turns evict both opening and whole-reply matches", () => {
  const detector = createRutDetector({ lookback: 2 });
  assert.equal(detector.checkReply("a", draft, [...openings, "ok"]).isRut, false);
  assert.equal(detector.checkReply("a", draft, [draft, "ok", "yes"]).isRut, false);
});

test("session histories and cooldowns remain independent", () => {
  const detector = createRutDetector();
  detector.recordIntervention("a");
  assert.equal(detector.checkReply("a", draft, openings).onCooldown, true);
  assert.equal(detector.checkReply("b", draft, questions).isRut, false);
  assert.equal(detector.checkReply("b", draft, openings).isRut, true);
});

test("best-of-N skips both kinds of rut without appending discarded candidates", () => {
  const detector = createRutDetector();
  const recent = Object.freeze([...questions, ...openings]);
  const fresh = "Both shelves will fit inside the cupboard.";
  const result = detector.pickLeastRepetitive("a", [
    draft, "Coffee is available downstairs. Which sounds better?", fresh,
  ], 0, recent);
  assert.equal(result.switched, true);
  assert.equal(result.content, fresh);
});

function setRutFlag(t, value) {
  const prior = process.env.MANA_RUT_DETECTION_ENABLED;
  t.after(() => {
    if (prior === undefined) delete process.env.MANA_RUT_DETECTION_ENABLED;
    else process.env.MANA_RUT_DETECTION_ENABLED = prior;
  });
  process.env.MANA_RUT_DETECTION_ENABLED = value;
}

// Exercise the shared turn decision in pipeline order, including retries
// where Best-of-N runs again inside the same turn.
function runTurn(detector, candidates, session = "chat") {
  const getTurn = detector.createTurnGuard(session);
  const pick = getTurn()?.pickLeastRepetitive(candidates, 0, openings);
  const reply = pick?.content ?? candidates[0];
  const retry = getTurn()?.checkReply(reply, openings).isRut ?? false;
  if (retry) {
    getTurn().pickLeastRepetitive(candidates, 0, openings);
    getTurn().recordIntervention();
  }
  return { swapped: pick?.switched ?? false, retry };
}

const varied = "The blue suitcase will fit under your seat.";
const skipped = { swapped: false, retry: false };

test("disabled detection preserves judge, skips retry and leaves cooldown untouched", (t) => {
  setRutFlag(t, "0");
  const detector = createRutDetector({ cooldownReplies: 1 });
  detector.recordIntervention("other");
  assert.deepEqual(runTurn(detector, [draft, varied]), skipped);
  assert.deepEqual(runTurn(detector, [draft, draft]), skipped);
  assert.deepEqual(runTurn(detector, [draft, varied], "other"), skipped);
  assert.equal(detector.cooldownSessionCount, 1);
  process.env.MANA_RUT_DETECTION_ENABLED = "1";
  assert.equal(runTurn(detector, [draft, varied]).swapped, true);
  assert.equal(runTurn(detector, [draft, draft], "retry").retry, true);
});

test("swap and retry each protect exactly three subsequent Best-of-N turns", (t) => {
  setRutFlag(t, "1");
  for (const alternative of [varied, draft]) {
    const detector = createRutDetector({ cooldownReplies: 3 });
    const run = () => runTurn(detector, [draft, alternative]);
    const expected = { swapped: alternative === varied, retry: alternative === draft };
    assert.deepEqual(run(), expected);
    for (let i = 0; i < 3; i++) assert.deepEqual(run(), skipped);
    assert.equal(detector.cooldownSessionCount, 0);
    assert.deepEqual(run(), expected);
  }
});

test("candidate inspection alone never spends a finalization tick", () => {
  const detector = createRutDetector({ cooldownReplies: 3 });
  detector.recordIntervention("chat");
  for (let i = 0; i < 3; i++) {
    assert.equal(detector.pickLeastRepetitive("chat", [draft, varied], 0, openings).onCooldown, true);
    assert.equal(detector.checkReply("chat", draft, openings).onCooldown, true);
  }
  assert.equal(detector.cooldownSessionCount, 0);
  assert.equal(detector.pickLeastRepetitive("chat", [draft, varied], 0, openings).switched, true);
});

test("capacity evicts oldest intervention and final ticks delete remaining entries", () => {
  const detector = createRutDetector({ cooldownReplies: 1, maxCooldownSessions: 2 });
  for (const id of ["a", "b", "a", "c"]) detector.recordIntervention(id);
  assert.equal(detector.cooldownSessionCount, 2);
  assert.equal(detector.checkReply("b", draft, openings).isRut, true);
  for (const id of ["a", "c"]) assert.equal(detector.checkReply(id, draft, openings).onCooldown, true);
  assert.equal(detector.cooldownSessionCount, 0);
  const disabled = createRutDetector({ cooldownReplies: 0 });
  disabled.recordIntervention("a");
  assert.equal(disabled.cooldownSessionCount, 0);
});
