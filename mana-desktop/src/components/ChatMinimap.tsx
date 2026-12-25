import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { detectArtifactsInMarkdown } from "../utils/artifactDetector";
import type { ChatMinimapEntry, ChatTurn, MinimapTurnAccent } from "../types/mana";

function getActiveVersionIndex(turn: ChatTurn): number {
  const len = Array.isArray(turn.versions) ? turn.versions.length : 0;
  if (len === 0) return -1;
  const raw = turn.versionIndex ?? turn.activeVersion ?? len - 1;
  const parsed = Number.isFinite(Number(raw)) ? Math.trunc(Number(raw)) : len - 1;
  return Math.max(0, Math.min(len - 1, parsed));
}

export function resolveVisibleTurnReply(turn: ChatTurn, streamingOverride?: string): string {
  if (typeof streamingOverride === "string" && streamingOverride.length > 0) {
    return streamingOverride;
  }
  if (Array.isArray(turn.versions) && turn.versions.length > 0) {
    const idx = getActiveVersionIndex(turn);
    const chosen = turn.versions[idx];
    if (typeof chosen === "string") return chosen;
    if (chosen && typeof chosen.assistant === "string") return chosen.assistant;
  }
  return turn.assistant || "";
}

export function resolveVisibleTurnSteps(turn: ChatTurn) {
  if (Array.isArray(turn.versions) && turn.versions.length > 0) {
    const idx = getActiveVersionIndex(turn);
    const chosen = turn.versions[idx];
    if (chosen && typeof chosen === "object" && Array.isArray(chosen.steps)) {
      return chosen.steps;
    }
  }
  return turn.steps;
}

export function stripMarkdownForPreview(text: string): string {
  let out = String(text || "");
  if (!out) return "";

  if (out.includes("```")) {
    const parts = out.split("```");
    out = parts.map((part, i) => (i % 2 === 1 ? " [code] " : part)).join(" ");
  }

  // Convert markdown links/images [label](url) -> label without nested quantifiers.
  out = out.replace(/!?\[([^\]\n]{1,200})\]\([^)\n]{1,500}\)/g, "$1");

  out = out
    .split(/\r?\n/)
    .map((line) => line.replace(/^[ \t]{0,4}(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d{1,3}\.[ \t]+)/, ""))
    .join(" ");

  return out.replace(/[`*_~]/g, "").replace(/\s+/g, " ").trim();
}

export function truncateWithEllipsis(text: string, maxChars: number): string {
  const clean = String(text || "").trim();
  if (maxChars <= 1 || clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

function classifyTurnAccent(
  turn: ChatTurn,
  visibleReply: string,
  visibleSteps: ChatTurn["steps"],
  versionLabel: string | null,
  sessionId?: string
): { accent: MinimapTurnAccent | null; accentLabel: string | null } {
  const stepList: { status?: string; label?: string; description?: string; title?: string }[] = [
    ...(turn.planSteps ?? []),
    ...(visibleSteps ?? []),
  ];
  const hasErrorStep = stepList.some((s) => s?.status === "error" || s?.status === "failed");
  if (hasErrorStep || /^error(?:\s|:)/i.test(visibleReply.trim())) {
    return { accent: "error", accentLabel: "Error" };
  }

  const hasApprovalStep = stepList.some(
    (s) =>
      s?.status === "waiting" ||
      /\bapprov(?:al|ed|e)\b/i.test(`${s?.label || ""} ${s?.description || ""} ${s?.title || ""}`)
  );
  if (hasApprovalStep) {
    return { accent: "approval", accentLabel: "Approval" };
  }

  if (detectArtifactsInMarkdown(visibleReply, sessionId).length > 0) {
    return { accent: "artifact", accentLabel: "Artifact" };
  }

  if ((visibleSteps?.length ?? 0) >= 3 || (turn.planSteps?.length ?? 0) >= 3) {
    return { accent: "tools", accentLabel: "Tools" };
  }

  if (turn.edited || versionLabel) {
    return { accent: "edited", accentLabel: versionLabel ?? "Edited" };
  }

  return { accent: null, accentLabel: null };
}

export function buildMinimapEntries(
  turns: ChatTurn[],
  opts?: { isReplying?: boolean; streamingText?: string; sessionId?: string }
): ChatMinimapEntry[] {
  return turns.map((turn, index) => {
    const isLast = index === turns.length - 1;
    const streamingOverride =
      isLast && opts?.isReplying && opts.streamingText ? opts.streamingText : undefined;
    const visibleReply = resolveVisibleTurnReply(turn, streamingOverride);
    const visibleSteps = resolveVisibleTurnSteps(turn);

    const versionCount = Array.isArray(turn.versions) ? turn.versions.length : 0;
    const activeVersionIdx = getActiveVersionIndex(turn);
    const versionLabel = versionCount > 1 && activeVersionIdx >= 0 ? `v${activeVersionIdx + 1}/${versionCount}` : null;

    const promptPreview =
      truncateWithEllipsis(stripMarkdownForPreview(turn.user || ""), 80) || "Untitled prompt";

    const replyPreview =
      isLast && opts?.isReplying && !visibleReply.trim()
        ? "Thinking..."
        : truncateWithEllipsis(stripMarkdownForPreview(visibleReply), 140) || "No reply yet";

    const { accent, accentLabel } = classifyTurnAccent(
      turn,
      visibleReply,
      visibleSteps,
      versionLabel,
      opts?.sessionId
    );

    const ariaLabel = `Turn ${index + 1} of ${turns.length}: ${promptPreview}${
      accentLabel ? ` (${accentLabel})` : ""
    }`;

    return {
      index,
      promptPreview,
      replyPreview,
      accent,
      accentLabel,
      versionLabel,
      ariaLabel,
    };
  });
}

const ACCENT_DOT_CLASS: Record<MinimapTurnAccent, string> = {
  error: "bg-red-500",
  approval: "bg-amber-400",
  artifact: "bg-[var(--mana-accent)]",
  tools: "bg-emerald-500",
  edited: "bg-violet-400",
};

const ACCENT_BADGE_CLASS: Record<MinimapTurnAccent, string> = {
  error: "bg-red-500/15 text-red-400",
  approval: "bg-amber-500/15 text-amber-400",
  artifact: "bg-[var(--mana-accent)]/15 text-[var(--mana-accent)]",
  tools: "bg-emerald-500/15 text-emerald-400",
  edited: "bg-violet-500/15 text-violet-400",
};

interface ChatMinimapProps {
  entries: ChatMinimapEntry[];
  activeIndex: number;
  onSelectTurn: (index: number) => void;
}

export function ChatMinimap({ entries, activeIndex, onSelectTurn }: ChatMinimapProps) {
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const [previewDismissed, setPreviewDismissed] = useState(false);
  const buttonRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    buttonRefs.current.length = entries.length;
  }, [entries.length]);

  const previewIndex = useMemo(() => {
    if (previewDismissed) return null;
    if (hoveredIndex !== null && entries[hoveredIndex]) return hoveredIndex;
    if (focusedIndex !== null && entries[focusedIndex]) return focusedIndex;
    return null;
  }, [entries, focusedIndex, hoveredIndex, previewDismissed]);

  if (entries.length === 0) return null;

  const previewEntry = previewIndex !== null ? entries[previewIndex] : null;
  const rawTopPct =
    previewIndex !== null ? ((previewIndex + 0.5) / Math.max(1, entries.length)) * 100 : 50;
  const clampedTopPct = Math.min(82, Math.max(18, rawTopPct));

  const moveFocusTo = (nextIdx: number) => {
    const clamped = Math.max(0, Math.min(entries.length - 1, nextIdx));
    setPreviewDismissed(false);
    setFocusedIndex(clamped);
    buttonRefs.current[clamped]?.focus();
  };

  const handleMarkerKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveFocusTo(idx + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveFocusTo(idx - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      moveFocusTo(0);
    } else if (e.key === "End") {
      e.preventDefault();
      moveFocusTo(entries.length - 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setPreviewDismissed(true);
    }
  };

  return (
    <nav
      aria-label="Chat turns minimap"
      className="relative shrink-0 w-8 border-l border-[var(--mana-border)]/70 bg-[var(--mana-panel)]/60 flex flex-col justify-between py-3 px-1 select-none"
      onMouseLeave={() => {
        setHoveredIndex(null);
      }}
    >
      <div
        role="list"
        className="flex-1 flex flex-col items-center justify-evenly gap-1 overflow-y-auto overflow-x-hidden"
      >
        {entries.map((entry) => {
          const isActive = entry.index === activeIndex;
          const isPreviewed = entry.index === previewIndex;
          return (
            <div key={entry.index} role="listitem" className="w-full flex justify-center">
              <button
                ref={(el) => {
                  buttonRefs.current[entry.index] = el;
                }}
                type="button"
                data-turn-marker={entry.index}
                data-active={isActive ? "true" : "false"}
                data-accent={entry.accent ?? ""}
                aria-current={isActive ? "true" : undefined}
                aria-label={entry.ariaLabel}
                onClick={() => {
                  setPreviewDismissed(false);
                  onSelectTurn(entry.index);
                }}
                onMouseEnter={() => {
                  setPreviewDismissed(false);
                  setHoveredIndex(entry.index);
                }}
                onFocus={() => {
                  setPreviewDismissed(false);
                  setFocusedIndex(entry.index);
                }}
                onBlur={() => {
                  setFocusedIndex((prev) => (prev === entry.index ? null : prev));
                }}
                onKeyDown={(e) => handleMarkerKeyDown(e, entry.index)}
                className="group w-6 h-3 flex items-center justify-end gap-0.5 rounded focus:outline-none focus-visible:ring-1 focus-visible:ring-[var(--mana-accent)]"
              >
                {entry.accent && (
                  <span
                    className={`w-1 h-1 rounded-full shrink-0 ${ACCENT_DOT_CLASS[entry.accent]}`}
                    aria-hidden="true"
                  />
                )}
                <span
                  aria-hidden="true"
                  className={`rounded-full transition-all ${
                    isActive
                      ? "w-4 h-[3px] bg-[var(--mana-accent)]"
                      : isPreviewed
                        ? "w-3.5 h-[2.5px] bg-[var(--mana-text)]/70"
                        : "w-2.5 h-[2px] bg-[var(--mana-muted)]/45 group-hover:w-3.5 group-hover:bg-[var(--mana-text)]/70"
                  }`}
                />
              </button>
            </div>
          );
        })}
      </div>

      {previewEntry && (
        <div
          role="tooltip"
          data-testid="minimap-preview"
          style={{ top: `${clampedTopPct}%` }}
          className="preview-pop pointer-events-none absolute right-full mr-2 -translate-y-1/2 z-30 w-64 max-w-[260px] overflow-hidden rounded-xl border border-[var(--mana-border)] bg-[var(--mana-panel)] shadow-lg px-3 py-2 text-left"
        >
          <div className="flex items-center justify-between gap-2 mb-0.5 text-[10px] text-[var(--mana-muted)]">
            <span>Turn {previewEntry.index + 1}</span>
            <div className="flex items-center gap-1 min-w-0">
              {previewEntry.versionLabel && (
                <span className="px-1.5 py-0.5 rounded bg-[var(--mana-panel2)] text-[9px] font-medium">
                  {previewEntry.versionLabel}
                </span>
              )}
              {previewEntry.accent && previewEntry.accentLabel && previewEntry.accentLabel !== previewEntry.versionLabel && (
                <span
                  className={`px-1.5 py-0.5 rounded text-[9px] font-medium ${ACCENT_BADGE_CLASS[previewEntry.accent]}`}
                >
                  {previewEntry.accentLabel}
                </span>
              )}
            </div>
          </div>
          <div className="font-semibold text-[11px] text-[var(--mana-text)] truncate">
            {previewEntry.promptPreview}
          </div>
          <div className="text-[11px] text-[var(--mana-muted)] line-clamp-2 break-words mt-0.5 leading-snug">
            {previewEntry.replyPreview}
          </div>
        </div>
      )}
    </nav>
  );
}
