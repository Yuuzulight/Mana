import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { isTauriRuntime } from "../api/tauriBridge";
import { mountSylphira, sylphiraIssue, type MountedSylphira } from "../avatar/sylphiraMount";
import type { AvatarStateName, InstalledAvatarInfo, Live2DStatus } from "../types/mana";

/** The installed avatar framed to the card, with a poster while it loads. */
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
  const rendererRef = useRef<MountedSylphira | null>(null);
  const inputRef = useRef({ state: "idle" as AvatarStateName, open: 0, form: 0 });
  const [live, setLive] = useState(false);
  const [issue, setIssue] = useState<string | null>(null);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const stateListener = listen<{ state?: AvatarStateName }>("companion-state", ({ payload }) => {
      if (!payload?.state) return;
      inputRef.current.state = payload.state;
      rendererRef.current?.setInput({ state: payload.state });
    });
    const lipListener = listen<{ open: number; form: number }>("lip-sync", ({ payload }) => {
      Object.assign(inputRef.current, payload);
      rendererRef.current?.setInput(payload);
    });
    return () => {
      void stateListener.then((unsubscribe) => unsubscribe()).catch(() => {});
      void lipListener.then((unsubscribe) => unsubscribe()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!status || !host) return;
    let cancelled = false;
    let destroy: (() => void) | null = null;
    const surface = document.createElement("div");
    surface.className = "absolute inset-0";
    host.append(surface);

    function fallback(error: unknown) {
      if (cancelled) return;
      rendererRef.current = null;
      setLive(false);
      setIssue(sylphiraIssue(error));
    }

    function activate(mounted: MountedSylphira | null) {
      if (cancelled) mounted?.destroy();
      else if (mounted) {
        destroy = mounted.destroy;
        rendererRef.current = mounted;
        mounted.setInput(inputRef.current);
        setLive(true);
      }
    }

    setIssue(null);
    void mountSylphira(surface, avatar, framing, fallback).then(activate).catch(fallback);
    return () => {
      cancelled = true;
      rendererRef.current = null;
      destroy?.();
      surface.remove();
      setLive(false);
    };
  }, [status, avatar, framing]);

  return (
    <>
      <div ref={hostRef} className="absolute inset-0" />
      {!live && (avatar.previewImageUrl ?? avatar.posterUrl) && (
        <img src={avatar.previewImageUrl ?? avatar.posterUrl ?? undefined} alt={avatar.slug} className={fallbackClassName} />
      )}
      {issue && (
        <p role="status" className="absolute bottom-1 left-1 right-1 rounded bg-[var(--mana-panel)]/95 px-2 py-1 text-[10px] text-[var(--mana-muted)]">
          {issue}
        </p>
      )}
    </>
  );
}
