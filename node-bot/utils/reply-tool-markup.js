// Apply only to user-visible text, after tool-call parsing.
function stripReplyToolMarkup(text, state = { hidden: null }) {
  const tag = /<(\/?)(tool_call|function|parameter|untrusted-[a-f0-9]+)(?:=[^<>\r\n]*)?>/gi;
  let clean = "";
  let cursor = 0;
  for (const match of text.matchAll(tag)) {
    if (!state.hidden) clean += text.slice(cursor, match.index);
    const name = match[2].toLowerCase();
    if (match[1]) {
      if (state.hidden === name) state.hidden = null;
    } else if (!state.hidden && !name.startsWith("untrusted-")) {
      state.hidden = name;
    }
    cursor = match.index + match[0].length;
  }
  if (!state.hidden) clean += text.slice(cursor);
  return clean.replace(/\n{3,}/g, "\n\n").trim();
}

module.exports = { stripReplyToolMarkup };
