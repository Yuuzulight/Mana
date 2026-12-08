import type { AttachmentCitation } from "../types/attachmentCitation";

function timestamp(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const paddedSeconds = String(seconds % 60).padStart(2, "0");
  const fraction = ms % 1000 ? `.${String(ms % 1000).padStart(3, "0")}` : "";
  return `${minutes}:${paddedSeconds}${fraction}`;
}

export function AttachmentCitations({ citations }: { citations?: AttachmentCitation[] }) {
  if (!citations?.length) return null;
  return (
    <section className="border-t border-[var(--mana-border)] pt-2" aria-label="Attachment citations">
      <p className="mb-1 text-[11px] font-medium text-[var(--mana-muted)]">Attachment citations</p>
      <ul className="space-y-1">
        {citations.map((citation, index) => {
          const location = citation.kind === "pdf"
            ? `Page ${citation.page}`
            : `${timestamp(citation.startMs)}–${timestamp(citation.endMs)}`;
          return (
            <li key={citation.id}>
              <details className="rounded border border-[var(--mana-border)] bg-[var(--mana-panel)] text-xs">
                <summary className="cursor-pointer break-all px-2 py-1 hover:text-[var(--mana-accent)]">
                  {index + 1}. {citation.filename} · {location}
                </summary>
                <blockquote className="max-h-44 overflow-y-auto whitespace-pre-wrap break-words p-2 pt-1">
                  {citation.excerpt}
                </blockquote>
              </details>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
