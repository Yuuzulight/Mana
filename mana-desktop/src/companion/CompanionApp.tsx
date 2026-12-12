import { useEffect, useRef, useState } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getLive2DStatus, getSettings, saveSettings } from "../api/tauriBridge";
import {
  defaultManaPuppetDef,
  ManaPuppet2DBackend,
  type ManaAvatarBackend,
  type TouchReactionEvent,
} from "../avatar";
import { mountSylphira, sylphiraIssue, type MountedSylphira } from "../avatar/sylphiraMount";
import { AvatarStateArbiter } from "./avatarState";
import type { AvatarStateName, Live2DStatus, ManaSettings } from "../types/mana";

function mapReactionToAvatarState(ev: TouchReactionEvent): AvatarStateName {
  if (ev.kind === "many") return "angry";
  if (ev.kind === "poke" || ev.expression === "surprised") return "excited";
  return "excited";
}

export default function CompanionApp() {
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const backendRef = useRef<ManaAvatarBackend | null>(null);
  const sylphiraRef = useRef<MountedSylphira | null>(null);
  const inputRef = useRef({ state: "idle" as AvatarStateName, open: 0, form: 0 });
  const heldPointerRef = useRef<number | null>(null);
  const arbiterRef = useRef(new AvatarStateArbiter());

  const [live2dStatus, setLive2dStatus] = useState<Live2DStatus | null>(null);
  const [avatarState, setAvatarState] = useState<AvatarStateName>("idle");
  const [mouthOpen, setMouthOpen] = useState(0);
  const [usingAvatarCanvas, setUsingAvatarCanvas] = useState(false);
  const [rendererIssue, setRendererIssue] = useState<string | null>(null);
  const [settings, setSettings] = useState<ManaSettings | null>(null);

  useEffect(() => {
    void getSettings().then(setSettings).catch(() => {});
    void getLive2DStatus().then(setLive2dStatus).catch(() => {});

    const u1 = listen<{ state?: AvatarStateName }>("companion-state", (ev) => {
      if (ev.payload?.state) {
        arbiterRef.current.setSpeech(ev.payload.state);
        const state = arbiterRef.current.resolve();
        setAvatarState(state);
        inputRef.current.state = state;
        sylphiraRef.current?.setInput({ state });
      }
    });
    const u2 = listen<{ open: number; form: number }>("lip-sync", (ev) => {
      setMouthOpen(ev.payload.open);
      Object.assign(inputRef.current, ev.payload);
      sylphiraRef.current?.setInput(ev.payload);
      backendRef.current?.setParams({
        mouthOpen: ev.payload.open,
        vowel: ev.payload.form,
      });
    });
    const u3 = listen("live2d-updated", () => {
      void getLive2DStatus().then(setLive2dStatus).catch(() => {});
    });

    return () => {
      void u1.then((f) => f());
      void u2.then((f) => f());
      void u3.then((f) => f());
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let activeBackend: ManaAvatarBackend | null = null;
    let sylphira: MountedSylphira | null = null;
    let unsubTouch: (() => void) | null = null;
    const host = canvasHostRef.current;
    if (!host) return;
    const surface = document.createElement("div");
    surface.className = "absolute inset-0";
    host.append(surface);
    const active =
      live2dStatus?.avatars.find((a) => a.slug === live2dStatus.activeAvatarSlug) ??
      live2dStatus?.avatars[0] ??
      null;

    async function mountPuppet() {
      try {
        activeBackend = new ManaPuppet2DBackend();
        activeBackend.mount(surface);
        await activeBackend.load(active?.model3Url ?? defaultManaPuppetDef());
        if (cancelled) {
          activeBackend.dispose();
          return;
        }
        backendRef.current = activeBackend;
        unsubTouch =
          activeBackend.onTouchReaction?.((ev) => {
            arbiterRef.current.pulseTouchReaction(mapReactionToAvatarState(ev));
            setAvatarState(arbiterRef.current.resolve());
            void emit("companion-touch-reaction", ev).catch(() => {});
          }) ?? null;
        setUsingAvatarCanvas(true);
      } catch {
        activeBackend?.dispose();
        if (cancelled) return;
        if (backendRef.current === activeBackend) backendRef.current = null;
        setUsingAvatarCanvas(false);
      }
    }

    function fallback(error: unknown) {
      if (cancelled) return;
      if (sylphiraRef.current === sylphira) sylphiraRef.current = null;
      setUsingAvatarCanvas(false);
      setRendererIssue(sylphiraIssue(error));
    }

    async function mountBackend() {
      if (!active || active.format === "mana2d") {
        await mountPuppet();
      } else {
        const mounted = await mountSylphira(surface, active, "full", fallback).catch((error) => {
          fallback(error);
          return null;
        });
        if (mounted) {
          if (cancelled) mounted.destroy();
          else {
            sylphira = mounted;
            sylphiraRef.current = mounted;
            mounted.setInput(inputRef.current);
            setUsingAvatarCanvas(true);
          }
        }
      }
    }

    setUsingAvatarCanvas(false);
    setRendererIssue(null);
    void mountBackend();
    return () => {
      cancelled = true;
      unsubTouch?.();
      heldPointerRef.current = null;
      sylphira?.destroy();
      if (sylphiraRef.current === sylphira) sylphiraRef.current = null;
      activeBackend?.dispose();
      if (backendRef.current === activeBackend) backendRef.current = null;
      surface.remove();
    };
  }, [live2dStatus]);

  const toModelPoint = (e: React.PointerEvent<HTMLDivElement>): [number, number] => {
    const rect = e.currentTarget.getBoundingClientRect();
    const cssX = e.clientX - rect.left;
    const cssY = e.clientY - rect.top;
    return backendRef.current ? backendRef.current.canvasToModel(cssX, cssY) : [cssX, cssY];
  };

  const handlePointerDown = async (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const backend = backendRef.current;
    if (backend) {
      const [mx, my] = toModelPoint(e);
      if (heldPointerRef.current !== null) {
        backend.touch("cancel", mx, my);
        heldPointerRef.current = null;
        return;
      }
      if (backend.touch("down", mx, my)) {
        heldPointerRef.current = e.pointerId;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // synthetic test pointer
        }
        e.preventDefault();
        return;
      }
      backend.poke(mx, my, 1);
    }

    try {
      const win = getCurrentWindow();
      await win.startDragging();
      if (settings) {
        const pos = await win.outerPosition();
        await saveSettings({ ...settings, avatarLeft: pos.x, avatarTop: pos.y });
      }
    } catch {
      // Wayland / non-Tauri fallback
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (heldPointerRef.current !== e.pointerId || !backendRef.current) return;
    const [mx, my] = toModelPoint(e);
    backendRef.current.touch("move", mx, my);
  };

  const handlePointerEnd = (
    e: React.PointerEvent<HTMLDivElement>,
    phase: "up" | "cancel"
  ) => {
    if (heldPointerRef.current !== e.pointerId || !backendRef.current) return;
    const [mx, my] = toModelPoint(e);
    backendRef.current.touch(phase, mx, my);
    heldPointerRef.current = null;
  };

  const activeAvatar =
    live2dStatus?.avatars.find((a) => a.slug === live2dStatus.activeAvatarSlug) ??
    live2dStatus?.avatars[0] ??
    null;
  const poster = activeAvatar?.previewImageUrl ?? activeAvatar?.posterUrl;

  return (
    <div
      onPointerDown={(e) => void handlePointerDown(e)}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => handlePointerEnd(e, "up")}
      onPointerCancel={(e) => handlePointerEnd(e, "cancel")}
      className="w-screen h-screen bg-transparent select-none cursor-grab active:cursor-grabbing flex flex-col items-center justify-end overflow-hidden"
    >
      <div ref={canvasHostRef} className={usingAvatarCanvas ? "absolute inset-0" : "absolute inset-0 invisible"} />
      {!usingAvatarCanvas && poster && (
        <div className="flex flex-col items-center pb-2 pointer-events-none">
          <img
            src={poster}
            alt={activeAvatar?.slug ?? "Avatar"}
            className="w-72 h-72 object-contain drop-shadow-2xl select-none pointer-events-none transition-transform duration-75"
            style={{
              transform: mouthOpen > 0.08 ? "scale(1.02) translateY(-2px)" : "scale(1)",
            }}
          />
        </div>
      )}
      {!usingAvatarCanvas && !poster && (
        <div className="flex flex-col items-center pb-3 pointer-events-none">
          <div className="w-36 h-48 rounded-3xl bg-gradient-to-b from-[#6a5fb8]/90 to-[#221f33]/90 border-2 border-[#a99ef0]/70 shadow-2xl flex flex-col items-center justify-center gap-3 backdrop-blur-md">
            <div className="flex gap-5">
              <span className="w-3 h-4 rounded-full bg-white/95" />
              <span className="w-3 h-4 rounded-full bg-white/95" />
            </div>
            <div
              className="w-6 rounded-full bg-pink-300/90 transition-all duration-75"
              style={{ height: `${Math.max(4, Math.round(4 + mouthOpen * 16))}px` }}
            />
            <span className="px-2 py-0.5 rounded-full bg-black/40 text-[10px] text-white/90 uppercase tracking-wider">
              {avatarState}
            </span>
          </div>
        </div>
      )}
      {rendererIssue && (
        <p role="status" className="absolute bottom-1 left-1 right-1 rounded bg-black/80 px-2 py-1 text-center text-[10px] text-white">
          {rendererIssue}
        </p>
      )}
    </div>
  );
}
