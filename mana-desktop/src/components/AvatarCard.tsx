import { useEffect, useRef, useState } from "react";
import { mountLive2D } from "../companion/live2dMount";
import type { InstalledAvatarInfo, Live2DStatus } from "../types/mana";

/** The live Live2D model, framed bust/waist/full; the preview PNG until (or unless) it loads. */
export function AvatarCard({
  status,
  avatar,
  framing,
  fallbackClassName,
}: {
  status: Live2DStatus | null;
  avatar: InstalledAvatarInfo;
  framing: string;
  fallbackClassName: string;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [live, setLive] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!status || !host) return;
    let cancelled = false;
    let destroy: (() => void) | null = null;
    mountLive2D(host, status, avatar.model3Url, host.clientWidth, host.clientHeight, framing)
      .then((m) => {
        if (cancelled) m?.destroy();
        else if (m) {
          destroy = m.destroy;
          setLive(true);
        }
      })
      .catch(() => setLive(false));
    return () => {
      cancelled = true;
      destroy?.();
      setLive(false);
    };
  }, [status, avatar.model3Url, framing]);

  return (
    <>
      <div ref={hostRef} className="absolute inset-0" />
      {!live && avatar.previewImageUrl && (
        <img src={avatar.previewImageUrl} alt={avatar.slug} className={fallbackClassName} />
      )}
    </>
  );
}
