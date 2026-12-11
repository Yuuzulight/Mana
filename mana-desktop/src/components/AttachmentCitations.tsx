import { useEffect, useMemo, useRef, useState, type MouseEvent, type SyntheticEvent } from "react";
import type { ManaBackendClient } from "../api/backendClient";
import type { AttachmentCitation } from "../types/attachmentCitation";
import { addInlineAttachmentCitations } from "../utils/attachmentCitationMarkup";

type PreviewClient = Pick<ManaBackendClient, "getAttachmentCitationPreview">;
type CitationRequest = { index: number };
type AudioCitation = Extract<AttachmentCitation, { kind: "audio" }>;

function timestamp(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const paddedSeconds = String(seconds % 60).padStart(2, "0");
  const fraction = ms % 1000 ? `.${String(ms % 1000).padStart(3, "0")}` : "";
  return `${minutes}:${paddedSeconds}${fraction}`;
}

function SourceHighlight({ citation }: { citation: AttachmentCitation }) {
  const pageText = citation.kind === "pdf" ? citation.pageText : undefined;
  const offset = pageText?.indexOf(citation.excerpt) ?? -1;
  const before = pageText && offset > 0 ? pageText.slice(0, offset) : "";
  const after = pageText && offset >= 0 ? pageText.slice(offset + citation.excerpt.length) : "";
  return (
    <blockquote className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words p-2 pt-1">
      {before}<mark className="bg-amber-200 text-slate-900">{citation.excerpt}</mark>{after}
    </blockquote>
  );
}

function seekAudio(event: SyntheticEvent<HTMLAudioElement>, startMs: number) {
  const audio = event.currentTarget;
  if (Number.isFinite(audio.duration)) audio.currentTime = Math.min(startMs / 1000, audio.duration);
}

function SourcePreview({ citation, client, sessionId }: {
  citation: AudioCitation; client: PreviewClient; sessionId: string;
}) {
  const [url, setUrl] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  const objectUrl = useRef<string>();

  useEffect(() => () => {
    pending.current?.abort();
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
  }, []);

  const close = () => {
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = undefined;
    setUrl(undefined);
  };

  const open = async () => {
    if (!citation.previewId || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError("");
    try {
      const blob = await client.getAttachmentCitationPreview(sessionId, citation.previewId, controller.signal);
      if (blob.type !== "audio/wav" || !blob.size) throw new Error("Invalid attachment preview");
      if (!controller.signal.aborted) {
        objectUrl.current = URL.createObjectURL(blob);
        setUrl(objectUrl.current);
      }
    } catch {
      if (!controller.signal.aborted) setError("The original preview is unavailable. The cited text is still shown above.");
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  if (!citation.previewId) return null;
  return (
    <div className="px-2 pb-2">
      {url ? (
        <>
          <button type="button" className="mb-2 underline" onClick={close}>Close source preview</button>
          <audio
            aria-label={`Audio at ${timestamp(citation.startMs)}`}
            className="w-full"
            controls
            src={url}
            onLoadedMetadata={(event) => seekAudio(event, citation.startMs)}
          />
          <p className="text-[10px] text-[var(--mana-muted)]">Starts at {timestamp(citation.startMs)}</p>
        </>
      ) : (
        <button type="button" className="underline disabled:opacity-60" disabled={loading} onClick={() => void open()}>
          {loading ? "Opening preview…" : `Open audio at ${timestamp(citation.startMs)}`}
        </button>
      )}
      {error && <p role="alert" className="mt-1 text-[var(--mana-warn)]">{error}</p>}
    </div>
  );
}

export function AttachmentCitations({ citations, requested, client, sessionId }: {
  citations?: AttachmentCitation[];
  requested?: CitationRequest;
  client?: PreviewClient;
  sessionId?: string | null;
}) {
  const items = useRef<(HTMLDetailsElement | null)[]>([]);
  useEffect(() => {
    if (!requested) return;
    const details = items.current[requested.index];
    if (!details) return;
    details.open = true;
    details.scrollIntoView?.({ block: "nearest" });
    details.querySelector("summary")?.focus();
  }, [requested]);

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
              <details
                ref={(element) => { items.current[index] = element; }}
                className="rounded border border-[var(--mana-border)] bg-[var(--mana-panel)] text-xs"
                onToggle={({ currentTarget }) => {
                  if (!currentTarget.open) currentTarget.querySelector("audio")?.pause();
                }}
              >
                <summary className="cursor-pointer break-all px-2 py-1 hover:text-[var(--mana-accent)]">
                  {index + 1}. {citation.filename} · {location}
                </summary>
                <SourceHighlight citation={citation} />
                {client && sessionId && citation.kind === "audio" && citation.previewId && (
                  <SourcePreview
                    key={`${sessionId}:${citation.previewId}`}
                    citation={citation}
                    client={client}
                    sessionId={sessionId}
                  />
                )}
              </details>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function AttachmentCitationReply({ html, citations, client, sessionId }: {
  html: string; citations?: AttachmentCitation[]; client: PreviewClient; sessionId?: string | null;
}) {
  const [requested, setRequested] = useState<CitationRequest>();
  const linkedHtml = useMemo(() => addInlineAttachmentCitations(html, citations?.length ?? 0), [html, citations?.length]);

  const openCitation = (event: MouseEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>("button[data-mana-attachment-citation]");
    if (!button || !event.currentTarget.contains(button)) return;
    const index = Number(button.dataset.manaAttachmentCitation);
    if (Number.isInteger(index) && index >= 0 && index < (citations?.length ?? 0)) setRequested({ index });
  };

  return (
    <>
      <div
        className="prose prose-sm max-w-none break-words"
        onClick={openCitation}
        dangerouslySetInnerHTML={{ __html: linkedHtml }}
      />
      <AttachmentCitations citations={citations} requested={requested} client={client} sessionId={sessionId} />
    </>
  );
}
