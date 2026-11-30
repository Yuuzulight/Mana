import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getLive2DStatus, getSettings, saveSettings } from "../api/tauriBridge";
import type { AvatarStateName, Live2DStatus, ManaSettings } from "../types/mana";

declare global {
  interface Window {
    Live2DCubismCore?: unknown;
  }
}

function loadScriptOnce(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (window.Live2DCubismCore) {
      resolve();
      return;
    }
    const existing = document.querySelector(`script[data-mana-cubism="1"]`);
    if (existing) {
      resolve();
      return;
    }
    const s = document.createElement("script");
    s.src = src;
    s.dataset.manaCubism = "1";
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("Failed to load live2dcubismcore.min.js"));
    document.head.appendChild(s);
  });
}

export default function CompanionApp() {
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const [live2dStatus, setLive2dStatus] = useState<Live2DStatus | null>(null);
  const [avatarState, setAvatarState] = useState<AvatarStateName>("idle");
  const [mouthOpen, setMouthOpen] = useState(0);
  const [usingWebGl, setUsingWebGl] = useState(false);
  const [settings, setSettings] = useState<ManaSettings | null>(null);

  const mouthRef = useRef({ open: 0, form: 0 });

  useEffect(() => {
    void getSettings().then(setSettings).catch(() => {});
    void getLive2DStatus().then(setLive2dStatus).catch(() => {});

    const u1 = listen<{ state?: AvatarStateName }>("companion-state", (ev) => {
      if (ev.payload?.state) setAvatarState(ev.payload.state);
    });
    const u2 = listen<{ open: number; form: number }>("lip-sync", (ev) => {
      mouthRef.current = { open: ev.payload.open, form: ev.payload.form };
      setMouthOpen(ev.payload.open);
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
    let destroyPixi: (() => void) | null = null;

    async function mountLive2D() {
      if (!live2dStatus?.webCoreInstalled || !live2dStatus.webCoreUrl) {
        setUsingWebGl(false);
        return;
      }
      const active =
        live2dStatus.avatars.find((a) => a.slug === live2dStatus.activeAvatarSlug) ??
        live2dStatus.avatars[0];
      if (!active || !canvasHostRef.current) {
        setUsingWebGl(false);
        return;
      }

      try {
        await loadScriptOnce(live2dStatus.webCoreUrl);
        const PIXI = await import("pixi.js");
        const { Live2DModel } = await import("pixi-live2d-display");
        (Live2DModel as unknown as { registerTicker: (t: unknown) => void }).registerTicker(PIXI.Ticker);

        if (cancelled || !canvasHostRef.current) return;
        const app = new PIXI.Application({
          width: 310,
          height: 420,
          transparent: true,
          backgroundAlpha: 0,
          antialias: true,
          autoDensity: true,
          resolution: window.devicePixelRatio || 1,
        });
        canvasHostRef.current.innerHTML = "";
        canvasHostRef.current.appendChild(app.view as HTMLCanvasElement);

        const model = await Live2DModel.from(active.model3Url, { autoInteract: true });
        if (cancelled) {
          app.destroy(true);
          return;
        }
        const scale = Math.min(300 / model.width, 400 / model.height);
        model.scale.set(scale);
        model.x = (310 - model.width) / 2;
        model.y = 420 - model.height;
        app.stage.addChild(model);

        app.ticker.add(() => {
          const core = (model.internalModel as { coreModel?: { setParameterValueById?: (id: string, v: number) => void } })?.coreModel;
          if (core?.setParameterValueById) {
            core.setParameterValueById("ParamMouthOpenY", mouthRef.current.open);
            core.setParameterValueById("ParamMouthForm", mouthRef.current.form);
          }
        });

        setUsingWebGl(true);
        destroyPixi = () => app.destroy(true);
      } catch {
        setUsingWebGl(false);
      }
    }

    void mountLive2D();
    return () => {
      cancelled = true;
      destroyPixi?.();
    };
  }, [live2dStatus]);

  const handleMouseDown = async (e: React.MouseEvent) => {
    if (e.button !== 0) return;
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

  const activeAvatar =
    live2dStatus?.avatars.find((a) => a.slug === live2dStatus.activeAvatarSlug) ??
    live2dStatus?.avatars[0] ??
    null;

  return (
    <div
      onMouseDown={(e) => void handleMouseDown(e)}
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
