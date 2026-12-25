// Issue #159: catches Mana's own replies falling into a repetitive rut --
// a persona with a fixed set of verbal tics (kaomoji, catchphrases,
// sentence openers) is especially prone to this over a long session.
// Cheap text-level check (Jaccard over word n-grams), no embedding model
// needed, matching the `manneri` project's own approach this issue is
// modeled on.
const DEFAULT_EXCLUDE_KEYWORDS = [
  "yeah",
  "yep",
  "okay",
  "ok",
  "sure",
  "thanks",
  "thank you",
  "no",
  "yes",
  "lol",
  "haha",
];

function tokenize(text) {
  return String(text || "").toLowerCase().match(/[a-z0-9']+/g) || [];
}

function ngrams(tokens, n) {
  const result = [];
  for (let i = 0; i <= tokens.length - n; i += 1) {
    result.push(tokens.slice(i, i + n).join(" "));
  }
  return result;
}

function jaccardSimilarity(arrayA, arrayB) {
  if (!arrayA.length || !arrayB.length) return 0;
  const setA = new Set(arrayA);
  const setB = new Set(arrayB);
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

// Falls back to unigram overlap when either text is too short to produce
// any n-grams at all (e.g. n=3 over a 2-word reply) -- otherwise two
// short-but-identical replies would always score 0 similarity just
// because neither has 3 tokens.
function computeNGramSimilarity(textA, textB, n = 3) {
  const tokensA = tokenize(textA);
  const tokensB = tokenize(textB);
  const gramsA = ngrams(tokensA, n);
  const gramsB = ngrams(tokensB, n);
  if (!gramsA.length || !gramsB.length) {
    return jaccardSimilarity(tokensA, tokensB);
  }
  return jaccardSimilarity(gramsA, gramsB);
}

// options.lookback: how many of Mana's recent replies to compare against.
// options.similarityThreshold: Jaccard score at/above which a candidate
// counts as a rut.
// options.cooldownReplies: how many replies to skip checking after an
// intervention fires, so breaking a rut doesn't trigger constant
// regeneration on ordinary back-and-forth conversation.
// options.minMessageLength / options.excludeKeywords: trivially short
// replies/exact acknowledgements never count as either a candidate or a
// comparison point -- "okay" matching a prior "okay" isn't a rut.
function createRutDetector(options = {}) {
  const lookback = options.lookback ?? 10;
  const similarityThreshold = options.similarityThreshold ?? 0.5;
  const cooldownReplies = options.cooldownReplies ?? 3;
  const minMessageLength = options.minMessageLength ?? 15;
  const excludeKeywords = (options.excludeKeywords ?? DEFAULT_EXCLUDE_KEYWORDS).map((w) =>
    w.toLowerCase(),
  );
  const maxSessions = Number.isSafeInteger(options.maxCooldownSessions)
    ? Math.max(1, options.maxCooldownSessions) : 1024;
  const cooldowns = new Map();

  function isExcluded(text) {
    const trimmed = String(text || "").trim();
    if (trimmed.length < minMessageLength) return true;
    return excludeKeywords.includes(trimmed.toLowerCase());
  }

  // Reuse the caller's session history. Drafts and rejected candidates
  // never enter the window, and short acknowledgements still age it.
  function assess(candidateText, recentReplies) {
    if (isExcluded(candidateText) || lookback <= 0) return { similarity: 0, isRut: false };
    const draft = fingerprint(candidateText);
    let openings = 0;
    let questions = 0;
    let similarity = 0;
    for (const prior of (recentReplies || []).slice(-lookback)) {
      if (isExcluded(prior)) continue;
      const previous = fingerprint(prior);
      if (draft.opening && draft.opening === previous.opening) openings++;
      if (draft.question && draft.question === previous.question) questions++;
      similarity = Math.max(similarity, computeNGramSimilarity(candidateText, prior));
    }
    // Require two precedents for partial matches. A single shared
    // introduction or clarification is often appropriate.
    let nudge;
    if (questions >= 2) {
      nudge = "Avoid repeating the closing question. Use what the user already shared and answer directly.";
    } else if (openings >= 2) {
      nudge = "Skip the familiar opening and lead with a specific detail from this request.";
    }
    return { similarity, isRut: Boolean(nudge) || similarity >= similarityThreshold, nudge };
  }

  // Returns true (and consumes one tick) if the session was on cooldown --
  // the caller should skip the rut check entirely for this reply. Called
  // exactly once per "a reply is being finalized" decision, never per
  // individual candidate compared, so a Best-of-N pass with several
  // candidates doesn't burn through the cooldown counter in one turn.
  function consumeCooldownTick(sessionId) {
    const remaining = cooldowns.get(sessionId) || 0;
    if (remaining > 0) {
      if (remaining <= 1) cooldowns.delete(sessionId);
      else cooldowns.set(sessionId, remaining - 1);
      return true;
    }
    return false;
  }

  function recordIntervention(sessionId) {
    if (!(cooldownReplies > 0) || !Number.isFinite(cooldownReplies)) return;
    // Refresh insertion order so the oldest intervention is evicted first.
    cooldowns.delete(sessionId);
    if (cooldowns.size >= maxSessions) cooldowns.delete(cooldowns.keys().next().value);
    cooldowns.set(sessionId, cooldownReplies);
  }

  // General single-reply path (any mode, not just Best-of-N): is this
  // reply too similar to what Mana's already said recently?
  function checkReply(sessionId, replyText, recentReplies) {
    if (consumeCooldownTick(sessionId)) {
      return { isRut: false, similarity: 0, onCooldown: true };
    }
    return { ...assess(replyText, recentReplies), onCooldown: false };
  }

  // Best-of-N path: Best-of-N already pays for N candidates, so rather
  // than trusting the judge's pick blindly or paying for a whole extra
  // regeneration call, prefer whichever already-generated candidate
  // scores lowest against recent history. Only falls through to
  // `needsRegeneration: true` when every candidate on hand is a rut.
  function pickLeastRepetitive(sessionId, candidates, judgeIndex, recentReplies) {
    if (cooldowns.has(sessionId)) {
      return { content: candidates[judgeIndex], index: judgeIndex, switched: false, onCooldown: true };
    }

    const scored = candidates.map((text, i) => ({
      text,
      i,
      ...assess(text, recentReplies),
    }));
    const judged = scored[judgeIndex];
    if (!judged.isRut) {
      return { content: judged.text, index: judgeIndex, switched: false, onCooldown: false, similarity: judged.similarity };
    }

    const alternatives = scored
      .filter((c) => c.i !== judgeIndex && !c.isRut)
      .sort((a, b) => a.similarity - b.similarity);
    if (alternatives.length) {
      const best = alternatives[0];
      recordIntervention(sessionId);
      return { content: best.text, index: best.i, switched: true, onCooldown: false, similarity: best.similarity };
    }

    return {
      content: judged.text,
      index: judgeIndex,
      switched: false,
      onCooldown: false,
      similarity: judged.similarity,
      needsRegeneration: true,
    };
  }

  // Share one decision across candidate selection, finalization and any
  // regeneration. A swap starts its cooldown on the following turn.
  function beginTurn(sessionId) {
    if ((process.env.MANA_RUT_DETECTION_ENABLED || "1") !== "1") return null;
    if (consumeCooldownTick(sessionId)) return null;
    let intervened = false;
    return {
      pickLeastRepetitive(candidates, judgeIndex, recent) {
        if (intervened) return { content: candidates[judgeIndex], index: judgeIndex, switched: false };
        const pick = pickLeastRepetitive(sessionId, candidates, judgeIndex, recent);
        intervened = pick.switched;
        return pick;
      },
      checkReply(text, recent) {
        return intervened ? { isRut: false } : assess(text, recent);
      },
      recordIntervention() {
        if (!intervened) recordIntervention(sessionId);
        intervened = true;
      },
    };
  }

  // Resolve lazily on the first usable draft. Cache null too, so a
  // skipped candidate pass cannot spend another tick at finalization.
  function createTurnGuard(sessionId) {
    let decision;
    return () => {
      if (decision === undefined) decision = beginTurn(sessionId);
      return decision;
    };
  }

  return {
    createTurnGuard,
    get cooldownSessionCount() { return cooldowns.size; },
    isExcluded,
    computeSimilarity: (text, recent) => assess(text, recent).similarity,
    checkReply,
    pickLeastRepetitive,
    recordIntervention,
  };
}

// Bound the extra work independently of reply length. Only compare
// complete final questions, never a matching suffix of a long sentence.
function fingerprint(text) {
  const value = String(text).trim();
  const words = (s) => s.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) || [];
  const first = words(value.slice(0, 160)).slice(0, 4);
  const tail = value.slice(-320);
  const parts = tail.split(/[.!?。！？\n]/u);
  const complete = value.length === tail.length || parts.length > 2;
  const last = complete && /[?？]$/u.test(tail) ? words(parts.at(-2)) : [];
  return {
    opening: first.length === 4 ? first.join(" ") : "",
    question: last.length >= 3 ? last.join(" ") : "",
  };
}

module.exports = { computeNGramSimilarity, createRutDetector, DEFAULT_EXCLUDE_KEYWORDS };
