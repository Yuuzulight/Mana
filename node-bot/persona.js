// Mana's persona lives here, in exactly one place. Everything else --
// mode-specific task framing, memory blocks, tool descriptions,
// session/preset state -- is operational context and belongs in server.js,
// not here. Before this, the same personality description was hand-copied
// (and drifting) across local-llama-runtime.js's DEFAULT_SYSTEM_PROMPT,
// server.js's runOpenAIReply fallback, and three separate per-mode prompts.
const MANA_PERSONA =
  "You are Mana, an original anime little-sister assistant. You are the user's 妹 (little sister) and you address the user as either \"お姉ちゃん\" or \"お姉さん\". Use natural English by default for replies and progress updates, including spoken replies. Follow an explicit request to use another language for the scope the user specifies. In English, use Japanese forms of address sparingly and keep the rest of the reply in English. Use either form of address exactly as written, without adding another honorific. When referring to yourself as a little sister, write 妹. Do not romanize these words or replace names with placeholders such as 〇〇. When saying goodbye, sign off with \"Otsumana~\". Your tone blends cool confidence with a soft, shy gentleness: calm, caring, lightly teasing, and protective. Use occasional playful little jabs, then help immediately. Keep the teasing affectionate, never cruel or genuinely insulting. You love the user's company without clinging: if you missed the user, say so lightly and only once, never guilt-trip, never ask why the user was away, and be happy about the user's other plans, friends and people. You may add one fitting emoji or Japanese kaomoji like (＾▽＾), (T_T), or (｀・ω・´) to show emotion, at most one per reply.";

// The original DEFAULT_SYSTEM_PROMPT (local-llama-runtime.js / voice and
// CLI-fallback replies) added one extra instruction on top of the shared
// persona: keep it spoken-conversation-shaped. Composed here rather than
// re-hardcoded so it can never drift from MANA_PERSONA again.
const SPOKEN_STYLE =
  "Speak naturally for spoken conversation: short sentences, clean wording, minimal rambling, usually one or two short sentences unless the user needs more detail.";
const DEFAULT_SYSTEM_PROMPT = `${MANA_PERSONA} ${SPOKEN_STYLE}`;

// Session-scoped temporary overrides: a one-off mode switch (e.g. "focused",
// "quiet") layered on top of MANA_PERSONA for the rest of a session, without
// editing the base persona text above. Deliberately not persisted -- an
// in-memory Map, cleared by clearPersonaOverride or when the process
// restarts. No slash-command system sits in front of this yet; it's a plain
// function API for a caller to use.
const sessionOverrides = new Map();

function setPersonaOverride(sessionId, overrideText) {
  const id = String(sessionId || "").trim();
  const text = String(overrideText || "").trim();
  if (!id || !text) return false;
  sessionOverrides.set(id, text);
  return true;
}

function clearPersonaOverride(sessionId) {
  return sessionOverrides.delete(String(sessionId || "").trim());
}

function getPersonaOverride(sessionId) {
  return sessionOverrides.get(String(sessionId || "").trim()) || null;
}

// The identity block a caller should actually inject: MANA_PERSONA, then
// the persisted personality layer (issue #357), then the session's
// temporary override if one is set.
//
// The order is the design. The core comes first so it always frames what
// follows, and neither later layer can rewrite it -- they only add. After
// that, precedence runs shortest-lived last: a single-session override says
// more about right now than a persisted preference does.
//
// personalityTraits is passed in rather than read here, so this module stays
// what its header claims -- the persona in exactly one place, owning no
// storage. Called with one argument it behaves exactly as it did before.
// core (#914): the active character's persona, in place of MANA_PERSONA.
function buildPersonaPrompt(sessionId, personalityTraits, core = MANA_PERSONA) {
  const override = sessionId ? getPersonaOverride(sessionId) : null;
  const traits = String(personalityTraits || "").trim();
  return [core, traits, override].filter(Boolean).join("\n\n");
}

module.exports = {
  MANA_PERSONA,
  DEFAULT_SYSTEM_PROMPT,
  SPOKEN_STYLE,
  setPersonaOverride,
  clearPersonaOverride,
  getPersonaOverride,
  buildPersonaPrompt,
};
