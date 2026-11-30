"use strict";

// Wave 1A #84: Non-Semantic Prompt-Steering Guardrails.
// Strips decorative emojis, zero-width/invisible formatting characters, and
// ornamental Unicode box-drawing/divider noise from coding & tool-execution
// instruction blocks — while strictly preserving fenced code blocks (```...```),
// inline code spans (`...`), and diff blocks untouched.

const INVISIBLE_CHARS_RE = /[\u200B-\u200D\u2060\uFEFF]/g;
const DECORATIVE_EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE00}-\u{FE0F}]/gu;
const BOX_DRAWING_RE = /^[\s═─━│┃┌┐└┘├┤┬┴┼╔╗╚╝╠╣╦╩╬★☆✨🔥🚀💡⚡🎯✅❌⚠️🧭]+$/gm;

function stripDecorativeTokens(segment) {
  return String(segment || "")
    .replace(INVISIBLE_CHARS_RE, "")
    .replace(DECORATIVE_EMOJI_RE, "")
    .replace(BOX_DRAWING_RE, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n");
}

function sanitizeCodingPrompt(text) {
  const raw = String(text || "");
  if (!raw) return "";

  // Split by fenced code blocks first, then inline backtick spans, so code
  // literals, regexes, and UI strings inside code remain byte-identical.
  const fenceSplitRe = /(```[\s\S]*?```)/g;
  const parts = raw.split(fenceSplitRe);
  const cleaned = parts.map((part, idx) => {
    if (idx % 2 === 1) return part; // fenced code block
    const inlineSplitRe = /(`[^`\r\n]+`)/g;
    return part
      .split(inlineSplitRe)
      .map((sub, subIdx) => (subIdx % 2 === 1 ? sub : stripDecorativeTokens(sub)))
      .join("");
  });

  return cleaned.join("").trim();
}

module.exports = {
  sanitizeCodingPrompt,
  stripDecorativeTokens,
};
