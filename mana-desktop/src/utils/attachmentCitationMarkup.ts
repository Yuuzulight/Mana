const selector = "[data-mana-attachment-citation]";
const marker = /\[Attachment (\d{1,2})\]/g;

// Accept sanitized Markdown output. Only text matches with validated
// metadata become buttons. The reply cannot supply its own control hooks.
export function addInlineAttachmentCitations(html: string, citationCount: number): string {
  if (citationCount <= 0) return html;
  const template = document.createElement("template");
  template.innerHTML = html;
  template.content.querySelectorAll(selector).forEach((element) =>
    element.removeAttribute("data-mana-attachment-citation"),
  );
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    if (node.parentElement?.closest("a, button, code, pre, textarea")) continue;
    const text = node.data;
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    for (const match of text.matchAll(marker)) {
      const number = Number(match[1]);
      if (!number || number > citationCount) continue;
      fragment.append(text.slice(cursor, match.index));
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.manaAttachmentCitation = String(number - 1);
      button.className = "rounded border border-[var(--mana-border)] bg-[var(--mana-panel)] px-1 text-[var(--mana-accent)]";
      button.textContent = `[${number}]`;
      button.setAttribute("aria-label", `Open attachment citation ${number}`);
      fragment.append(button);
      cursor = match.index + match[0].length;
    }
    if (cursor > 0) {
      fragment.append(text.slice(cursor));
      node.replaceWith(fragment);
    }
  }
  return template.innerHTML;
}
