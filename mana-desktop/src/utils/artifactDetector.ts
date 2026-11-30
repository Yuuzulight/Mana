import type { DetectedArtifact } from "../types/mana";

const FENCE_RE = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;

export function detectArtifactsInMarkdown(
  markdown: string,
  sessionId?: string,
  existing: DetectedArtifact[] = []
): DetectedArtifact[] {
  const results: DetectedArtifact[] = [];
  const allKnown = [...existing];
  let match: RegExpExecArray | null;
  FENCE_RE.lastIndex = 0;

  while ((match = FENCE_RE.exec(markdown)) !== null) {
    const lang = (match[1] || "txt").toLowerCase().trim();
    const content = match[2] ?? "";
    const isRich = lang === "html" || lang === "mermaid";
    const lineCount = content.split("\n").length;

    if (!isRich && lineCount < 6 && content.length < 220) {
      continue;
    }

    const title = inferTitle(lang, content);
    const threadId = `${lang}:${title.toLowerCase()}`;
    const priorInThread = allKnown.filter((a) => a.threadId === threadId);
    const versionIndex = priorInThread.length + 1;
    const totalVersions = versionIndex;

    const item: DetectedArtifact = {
      id: `${threadId}:v${versionIndex}:${results.length}`,
      language: lang,
      title,
      content,
      threadId,
      versionIndex,
      totalVersions,
      sessionId,
      createdAt: new Date().toISOString(),
    };
    allKnown.push(item);
    results.push(item);
  }

  return results;
}

function inferTitle(lang: string, content: string): string {
  if (lang === "html") {
    const m = content.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (m?.[1]?.trim()) return m[1].trim().slice(0, 60);
    return "HTML Page";
  }
  if (lang === "mermaid") {
    return "Mermaid Diagram";
  }
  return `${lang.toUpperCase()} Snippet`;
}

// Mirrors HtmlArtifact.WithCsp from ArtifactViewerForm.cs so exported/browser-opened
// artifacts cannot make outbound network connections.
export function buildCspWrappedHtml(rawHtml: string): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none';">`;
  const headMatch = rawHtml.match(/<head\b[^>]*>/i);
  if (headMatch && headMatch.index !== undefined) {
    const idx = headMatch.index + headMatch[0].length;
    return rawHtml.slice(0, idx) + cspMeta + rawHtml.slice(idx);
  }
  const docMatch = rawHtml.match(/^\s*<!doctype[^>]*>/i);
  if (docMatch && docMatch.index !== undefined) {
    const idx = docMatch.index + docMatch[0].length;
    return rawHtml.slice(0, idx) + cspMeta + rawHtml.slice(idx);
  }
  return cspMeta + rawHtml;
}
