import { useEffect, useRef, useState } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getLive2DStatus, getSettings, saveSettings } from "../api/tauriBridge";
import {
  createAvatarBackend,
  defaultManaPuppetDef,
  type ManaAvatarBackend,
  type TouchReactionEvent,
} from "../avatar";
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
  const heldPointerRef = useRef<number | null>(null);
  const arbiterRef = useRef(new AvatarStateArbiter());

  const [live2dStatus, setLive2dStatus] = useState<Live2DStatus | null>(null);
  const [avatarState, setAvatarState] = useState<AvatarStateName>("idle");
  const [mouthOpen, setMouthOpen] = useState(0);
  const [usingWebGl, setUsingWebGl] = useState(false);
  const [settings, setSettings] = useState<ManaSettings | null>(null);

  useEffect(() => {
    void getSettings().then(setSettings).catch(() => {});
    void getLive2DStatus().then(setLive2dStatus).catch(() => {});

    const u1 = listen<{ state?: AvatarStateName }>("companion-state", (ev) => {
      if (ev.payload?.state) {
        arbiterRef.current.setSpeech(ev.payload.state);
        setAvatarState(arbiterRef.current.resolve());
      }
    });
    const u2 = listen<{ open: number; form: number }>("lip-sync", (ev) => {
      setMouthOpen(ev.payload.open);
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
    let unsubTouch: (() => void) | null = null;

    async function mountBackend() {
      const host = canvasHostRef.current;
      if (!host) return;

      const active =
        live2dStatus?.avatars.find((a) => a.slug === live2dStatus.activeAvatarSlug) ??
        live2dStatus?.avatars[0] ??
        null;

      const wantLive2d =
        !!active &&
        (active.format ?? "live2d") === "live2d" &&
        !!live2dStatus?.webCoreInstalled &&
        !!live2dStatus?.webCoreUrl;

      const wantPng = !!active && active.format === "png";

      try {
        if (wantLive2d && active) {
          activeBackend = createAvatarBackend("live2d", { webCoreUrl: live2dStatus?.webCoreUrl });
          activeBackend.mount(host);
          await activeBackend.load(active.model3Url);
        } else if (wantPng && active) {
          activeBackend = createAvatarBackend("png");
          activeBackend.mount(host);
          await activeBackend.load(active.posterUrl ?? active.previewImageUrl ?? active.model3Url);
        } else {
          // Default zero-dependency WebGL2 Mana 2.5D layered-mesh puppet
          activeBackend = createAvatarBackend("mana2d");
          activeBackend.mount(host);
          const source =
            active && active.format === "mana2d" ? active.model3Url : defaultManaPuppetDef();
          await activeBackend.load(source);
        }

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
        setUsingWebGl(true);
      } catch {
        activeBackend?.dispose();
        backendRef.current = null;
        setUsingWebGl(false);
      }
    }

    void mountBackend();
    return () => {
      cancelled = true;
      unsubTouch?.();
      activeBackend?.dispose();
      if (backendRef.current === activeBackend) backendRef.current = null;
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

  return (
    <div
      onPointerDown={(e) => void handlePointerDown(e)}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => handlePointerEnd(e, "up")}
      onPointerCancel={(e) => handlePointerEnd(e, "cancel")}
      className="w-screen h-screen bg-transparent select-none cursor-grab active:cursor-grabbing flex flex-col items-center justify-end overflow-hidden"
    >
      <div ref={canvasHostRef} className={usingWebGl ? "w-full h-full" : "hidden"} />
      {!usingWebGl && activeAvatar?.previewImageUrl && (
        <div className="flex flex-col items-center pb-2 pointer-events-none">
          <img
            src={activeAvatar.previewImageUrl}
            alt={activeAvatar.slug}
            className="w-72 h-72 object-contain drop-shadow-2xl select-none pointer-events-none transition-transform duration-75"
            style={{
              transform: mouthOpen > 0.08 ? "scale(1.02) translateY(-2px)" : "scale(1)",
            }}
          />
        </div>
      )}
      {!usingWebGl && !activeAvatar?.previewImageUrl && (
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
    </div>
  );
}
