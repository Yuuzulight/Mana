import { useState } from "react";
import { Check, Sparkles } from "lucide-react";
import type { InstalledAvatarInfo } from "../types/mana";

export interface AvatarGalleryCardProps {
  avatar: InstalledAvatarInfo;
  active?: boolean;
  onSelect?: (slug: string) => void;
}

const FORMAT_LABELS: Record<string, string> = {
  mana2d: "Mana 2.5D",
  live2d: "Live2D",
  png: "PNGTuber",
  vrm: "VRM",
};

/**
 * Zero-WebGL avatar gallery card (inspired by livliv.ai/discover):
 * renders a lazy static poster at rest and mounts an animated WebP overlay
 * only while hovered or keyboard-focused, keeping GPU/WebGL overhead at zero.
 */
export function AvatarGalleryCard({ avatar, active = false, onSelect }: AvatarGalleryCardProps) {
  const [hovering, setHovering] = useState(false);
  const poster = avatar.posterUrl ?? avatar.previewImageUrl ?? null;
  const animatedPreview = avatar.previewWebpUrl ?? null;
  const formatLabel = FORMAT_LABELS[avatar.format ?? "live2d"] ?? "Live2D";

  const activatePreview = () => {
    if (animatedPreview) setHovering(true);
  };
  const deactivatePreview = () => setHovering(false);

  return (
    <button
      type="button"
      onClick={() => onSelect?.(avatar.slug)}
      onMouseEnter={activatePreview}
      onMouseLeave={deactivatePreview}
      onFocus={activatePreview}
      onBlur={deactivatePreview}
      aria-pressed={active}
      data-testid={`avatar-card-${avatar.slug}`}
      className={`group relative flex flex-col text-left rounded-xl border transition-all overflow-hidden bg-[var(--mana-panel2)] ${
        active
          ? "border-[var(--mana-accent)] ring-2 ring-[var(--mana-accent)]/40"
          : "border-[var(--mana-border)] hover:border-[var(--mana-accent)]/60"
      }`}
    >
      <div className="relative aspect-[4/5] w-full overflow-hidden bg-[#181722] flex items-center justify-center">
        {poster ? (
          <img
            src={poster}
            alt={avatar.slug}
            loading="lazy"
            decoding="async"
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.04]"
          />
        ) : (
          <Sparkles className="w-7 h-7 text-[var(--mana-accent)]/70" />
        )}
        {hovering && animatedPreview && (
          <img
            src={animatedPreview}
            alt=""
            data-testid={`avatar-preview-${avatar.slug}`}
            className="absolute inset-0 h-full w-full scale-[1.04] object-cover"
          />
        )}
        <span className="absolute left-2 top-2 rounded-full bg-black/65 px-2 py-0.5 text-[10px] font-medium text-white backdrop-blur-sm">
          {formatLabel}
        </span>
        {active && (
          <span className="absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full bg-[var(--mana-accent)] text-white">
            <Check className="w-3 h-3" />
          </span>
        )}
      </div>
      <div className="px-2.5 py-2">
        <p className="truncate text-xs font-semibold text-[var(--mana-fg)]">{avatar.slug}</p>
        <p className="text-[10px] text-[var(--mana-muted)]">
          {avatar.hasPreset ? "Expression preset ready" : formatLabel}
        </p>
      </div>
    </button>
  );
}
