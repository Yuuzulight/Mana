import { useEffect, useRef, useState } from "react";
import type { MouseEvent, PointerEvent } from "react";
import { Crop } from "lucide-react";
import {
  containedPreview,
  cropArcanaPreview,
  toPreviewPoint,
  type PreviewPoint,
} from "../utils/arcanaPreview";

interface ArcanaPreviewProps {
  source: string | null;
  emptyText?: string;
  onPageClick?: (point: PreviewPoint, button: "left" | "right") => void;
  loadSnipFrame?: (signal: AbortSignal) => Promise<{ source: string; title: string }>;
  onSaveSnip?: (file: File, title: string) => void;
  disabled: boolean;
}

interface Selection {
  pointer: number;
  start: PreviewPoint;
  end: PreviewPoint;
}

export function ArcanaPreview({ source, emptyText = "Waiting for Arcana frame…", onPageClick, loadSnipFrame, onSaveSnip, disabled }: ArcanaPreviewProps) {
  const image = useRef<HTMLImageElement>(null);
  const preview = useRef<HTMLDivElement>(null);
  const drag = useRef<Selection | null>(null);
  const suppressClick = useRef(false);
  const generation = useRef(0);
  const pendingFrame = useRef<AbortController | null>(null);
  const [frozenFrame, setFrozenFrame] = useState<{ source: string; title: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const selecting = frozenFrame !== null;
  const displayedSource = frozenFrame?.source ?? source;

  useEffect(() => () => {
    generation.current++;
    pendingFrame.current?.abort();
  }, []);

  const cancel = () => {
    generation.current++;
    pendingFrame.current?.abort();
    pendingFrame.current = null;
    drag.current = null;
    setSelection(null);
    setFrozenFrame(null);
    setLoading(false);
    setSaving(false);
    setNotice("");
  };

  const startSnip = async () => {
    if (!loadSnipFrame || pendingFrame.current) return;
    setError("");
    setNotice("");
    const request = new AbortController();
    pendingFrame.current = request;
    setLoading(true);
    try {
      const frame = await loadSnipFrame(request.signal);
      if (request.signal.aborted) return;
      setFrozenFrame(frame);
      preview.current?.focus();
    } catch (cause) {
      if (!request.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (pendingFrame.current === request) {
        pendingFrame.current = null;
        setLoading(false);
      }
    }
  };

  const pointOf = (event: MouseEvent<HTMLImageElement>, clamp = false) => {
    const frame = event.currentTarget;
    const fitted = containedPreview(frame.getBoundingClientRect(), frame.naturalWidth, frame.naturalHeight);
    return fitted && toPreviewPoint(fitted, event.clientX, event.clientY, clamp);
  };

  const startDrag = (event: PointerEvent<HTMLImageElement>) => {
    suppressClick.current = selecting;
    if (!selecting || saving || disabled || event.button !== 0 || drag.current) return;
    event.preventDefault();
    const frame = event.currentTarget;
    if (!frame.complete || (frame.currentSrc || frame.src) !== frozenFrame.source) {
      setError("Wait for the captured tab to finish loading.");
      return;
    }
    const start = pointOf(event);
    if (!start) return;
    drag.current = { pointer: event.pointerId, start, end: start };
    setSelection(drag.current);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const continueDrag = (event: PointerEvent<HTMLImageElement>) => {
    if (drag.current?.pointer !== event.pointerId) return;
    const end = pointOf(event, true);
    if (!end) return;
    drag.current = { ...drag.current, end };
    setSelection(drag.current);
  };

  const finishDrag = async (event: PointerEvent<HTMLImageElement>) => {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId) return;
    drag.current = null;
    const end = pointOf(event, true);
    if (!end || !frozenFrame || !onSaveSnip) {
      setSelection(null);
      return;
    }
    const ticket = ++generation.current;
    setSelection({ ...current, end });
    setSaving(true);
    try {
      const file = await cropArcanaPreview(event.currentTarget, current.start, end);
      if (generation.current !== ticket) return;
      onSaveSnip(file, frozenFrame.title);
      setError("");
      setNotice("Region saved. You can draw another region.");
    } catch (cause) {
      if (generation.current === ticket) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (generation.current === ticket) {
        setSelection(null);
        setSaving(false);
      }
    }
  };

  const clickPage = (event: MouseEvent<HTMLImageElement>, button: "left" | "right") => {
    if (selecting || suppressClick.current || !onPageClick) return;
    const point = pointOf(event);
    if (point) onPageClick(point, button);
  };

  const imageBounds = selection && image.current?.getBoundingClientRect();
  const fitted = imageBounds && image.current
    ? containedPreview(imageBounds, image.current.naturalWidth, image.current.naturalHeight)
    : null;
  const region = selection && imageBounds && fitted ? {
    left: fitted.left - imageBounds.left + Math.min(selection.start.x, selection.end.x) * fitted.width,
    top: fitted.top - imageBounds.top + Math.min(selection.start.y, selection.end.y) * fitted.height,
    width: Math.abs(selection.start.x - selection.end.x) * fitted.width,
    height: Math.abs(selection.start.y - selection.end.y) * fitted.height,
  } : null;

  return (
    <div className="space-y-1">
      <div
        ref={preview}
        tabIndex={-1}
        className="relative flex h-44 items-center justify-center overflow-hidden rounded-lg border border-[var(--mana-border)] bg-[var(--mana-bg)]"
        onKeyDown={(event) => {
          if (event.key === "Escape" && (selecting || loading)) {
            event.stopPropagation();
            cancel();
          }
        }}
      >
        {displayedSource ? (
          <img
            ref={image}
            src={displayedSource}
            alt="Arcana browser view"
            draggable={false}
            className={`h-full w-full object-contain ${selecting ? "touch-none cursor-crosshair" : onPageClick ? "cursor-pointer" : ""}`}
            onPointerDown={startDrag}
            onPointerMove={continueDrag}
            onPointerUp={(event) => void finishDrag(event)}
            onPointerCancel={(event) => {
              if (drag.current?.pointer !== event.pointerId) return;
              drag.current = null;
              setSelection(null);
            }}
            onClick={(event) => clickPage(event, "left")}
            onContextMenu={(event) => {
              if (selecting || onPageClick) event.preventDefault();
              clickPage(event, "right");
            }}
          />
        ) : (
          <span className="text-[var(--mana-muted)]">{emptyText}</span>
        )}
        {region && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute border-2 border-[var(--mana-accent)]"
            style={{ ...region, boxShadow: "0 0 0 1000px rgb(0 0 0 / 45%)" }}
          />
        )}
      </div>
      {onSaveSnip && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="flex items-center gap-1 rounded border border-[var(--mana-border)] bg-[var(--mana-panel2)] px-2 py-1 hover:border-[var(--mana-accent)] disabled:opacity-50"
            disabled={!selecting && !loading && (disabled || !loadSnipFrame)}
            onClick={selecting || loading ? cancel : () => void startSnip()}
          >
            <Crop className="h-3.5 w-3.5" />
            {selecting ? "Finish snipping" : loading ? "Cancel capture" : "Snip regions"}
          </button>
          {selecting && (
            <span className="text-[var(--mana-muted)]" role="status">
              {saving ? "Preparing selection…" : "Drag over each area you want to save."}
            </span>
          )}
        </div>
      )}
      {notice && <p className="text-[var(--mana-muted)]" role="status">{notice}</p>}
      {error && <p className="text-[var(--mana-warn)]" role="alert">{error}</p>}
    </div>
  );
}
