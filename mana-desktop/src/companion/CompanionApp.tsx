import { displayMode, HudRings, sessionKey, useHud } from "../components/DesktopHud";
import { applyThemePreset } from "../theme/presets";
import { watchGaming } from "./watchGaming";
import { ManaBackendClient } from "../api/backendClient";
import { face, startPresence, touchZone, type Sample } from "../avatar/presence";
import { reactToPack, usePackReaction, usePacks } from "../contentPacks";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getBackendConnection, getLive2DStatus, getSettings, isTauriRuntime, saveSettings } from "../api/tauriBridge";
import {
  createAvatarBackend,
  defaultManaPuppetDef,
  type ManaAvatarBackend,
  type TouchReactionEvent,
} from "../avatar";
import { AvatarStateArbiter } from "./avatarState";
import type { AvatarStateName, Live2DStatus, ManaSettings } from "../types/mana";

const TAP_SLOP_PX = 5;

function mapReactionToAvatarState(ev: TouchReactionEvent): AvatarStateName {
  if (ev.kind === "many") return "angry";
  if (ev.kind === "poke" || ev.expression === "surprised") return "excited";
  return "excited";
}

export function cancelDrag(held: { current: number | null }, backend: Pick<ManaAvatarBackend, "touch"> | null, pointer = held.current) {
  if (held.current === null || held.current !== pointer) return;
  held.current = null;
  backend?.touch("cancel", 0, 0);
}

export default function CompanionApp() {
  const { active: pack } = usePacks();
  const preset = pack?.manifest?.avatar;
  const stopReaction = usePackReaction(pack);
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const gaming = useRef(false);
  const presence = useRef<ReturnType<typeof startPresence> | null>(null);
  const lip = useRef({ open: 0, form: 0 });
  const remoteGame = useRef(false);
  const claimedTouch = useRef(false);
  const click = useRef<{ x: number; y: number; revision: string; id: string; compact: boolean } | null>(null);
  const backendRef = useRef<ManaAvatarBackend | null>(null);
  const heldPointerRef = useRef<number | null>(null);
  const arbiterRef = useRef(new AvatarStateArbiter());

  const [live2dStatus, setLive2dStatus] = useState<Live2DStatus | null>(null);
  const activeAvatar =
    live2dStatus?.avatars.find(a => a.slug === preset) ??
    live2dStatus?.avatars.find(a => a.slug === live2dStatus.activeAvatarSlug) ??
    live2dStatus?.avatars[0] ??
    null;
  const [avatarState, setAvatarState] = useState<AvatarStateName>("idle");
  const [mouthOpen, setMouthOpen] = useState(0);
  const [usingWebGl, setUsingWebGl] = useState(false);
  type Region = { version: number; compact: boolean };
  const [applied, setApplied] = useState<Region | null>(() =>
    isTauriRuntime() ? null : { version: 0, compact: false }
  );
  const [settings, setSettings] = useState<ManaSettings | null>(null);
  const { pet, rings, visible } = displayMode(settings);
  const [nativeGame, setNativeGame] = useState(false);
  const [backendGame, setBackendGame] = useState(false);
  const [suspended, setSuspended] = useState(false);
  const [hiddenWindow, setHiddenWindow] = useState(false);
  const [session, setSession] = useState(() => localStorage.getItem(sessionKey) || undefined);
  const [client, setClient] = useState<ManaBackendClient | null>(null);
  const paused = nativeGame || backendGame || (pet && suspended) || hiddenWindow;
  const data = useHud(client, session, paused || !visible || !applied);
  const [badge, setBadge] = useState("");
  useEffect(() => {
    arbiterRef.current.setWorkload(data?.profile ?? "default", data?.background ?? 0);
    setBadge(arbiterRef.current.cue(paused).badge);
  }, [data?.profile, data?.background, paused]);
  useEffect(() => {
    if (settings?.themePreset) applyThemePreset(settings.themePreset, settings.accentHex);
  }, [settings?.themePreset, settings?.accentHex]);
  useEffect(() => {
    if (!isTauriRuntime() || !settings?.themePreset) return;
    let disposed = false;
    void getBackendConnection().then(({ baseUrl, launcherKey }) => {
      if (!disposed) setClient(new ManaBackendClient(baseUrl, launcherKey));
    }).catch(() => {});
    const sync = () => setSession(localStorage.getItem(sessionKey) || undefined);
    sync();
    window.addEventListener("storage", sync);
    return () => { disposed = true; window.removeEventListener("storage", sync); };
  }, [settings?.backendBaseUrl, !!settings?.themePreset]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const accept = (next: Region) => {
      if (!disposed) setApplied((old) => old && old.version >= next.version ? old : next);
    };
    const sync = async () => {
      try {
        if (!stop) stop = await listen<Region>("presence-region", ({ payload }) => accept(payload));
        if (disposed) return stop();
        const snapshot = await invoke<Region | null>("companion_region_snapshot");
        if (snapshot) accept(snapshot);
        // A hidden, never-shown companion gets its first state from native show.
      } catch {
        if (!disposed) retry = setTimeout(sync, 250);
      }
    };
    void sync();
    return () => {
      disposed = true;
      clearTimeout(retry);
      stop?.();
    };
  }, []);

  useEffect(() => {
    void getSettings().then(setSettings).catch(() => {});
    void getLive2DStatus().then(setLive2dStatus).catch(() => {});

    const cancel = () => cancelDrag(heldPointerRef, backendRef.current);

    const hidden = listen("presence-hidden", () => {
      setHiddenWindow(true);
      if (presence.current) presence.current.reset();
      else cancel();
    });
    const shown = listen("presence-shown", () => setHiddenWindow(false));

    const game = listen<boolean>("presence-game", ({ payload }) => {
      if (payload) presence.current?.suspend();
      gaming.current = payload;
      setNativeGame(payload);
      backendRef.current?.setGameMode?.(payload);
    });
    const updates = listen<ManaSettings>("settings-updated", ({ payload }) => setSettings(payload));
    function refreshSpeech() {
      const state = arbiterRef.current.resolve();
      setAvatarState(state);
      backendRef.current?.setParams(face(state, lip.current));
    }
    let emotionTimer: number | undefined;
    const u1 = listen<{ state?: AvatarStateName }>("companion-state", (ev) => {
      if (ev.payload?.state) {
        window.clearTimeout(emotionTimer);
        arbiterRef.current.setSpeech(ev.payload.state);
        if (["done", "excited", "angry", "sad", "disgusted"].includes(ev.payload.state)) {
          emotionTimer = window.setTimeout(() => {
            arbiterRef.current.setSpeech("idle");
            refreshSpeech();
          }, 2200);
        }
        refreshSpeech();
      }
    });
    const u2 = listen<{ open: number; form: number }>("lip-sync", (ev) => {
      lip.current = ev.payload;
      const params = face(arbiterRef.current.resolve(), lip.current);
      setMouthOpen(params.mouthOpen);
      backendRef.current?.setParams(params);
    });
    const u3 = listen("live2d-updated", () => {
      void getLive2DStatus().then(setLive2dStatus).catch(() => {});
    });

    return () => {
      window.clearTimeout(emotionTimer);


      void shown.then(f => f());
      void hidden.then((f) => f());
      cancel();
      void game.then((f) => f());
      void updates.then((f) => f());
      void u1.then((f) => f());
      void u2.then((f) => f());
      void u3.then((f) => f());
    };
  }, []);

  useEffect(() => {
    remoteGame.current = false;
    setBackendGame(false);
    if (!settings?.gamingModeDetection) return;
    return watchGaming(async (signal) => {
      const { baseUrl, launcherKey } = await getBackendConnection();
      signal.throwIfAborted();
      const client = new ManaBackendClient(baseUrl, launcherKey);
      return (await client.getGamingStatus(signal)).gamingAppRunning;
    }, (running) => {
      if (running) presence.current?.suspend();
      remoteGame.current = running;
      setBackendGame(running);
    });
  }, [settings?.gamingModeDetection]);

  useEffect(() => {
    setSuspended(false);
    if (!pet) return;
    let cancelled = false;
    let activeBackend: ManaAvatarBackend | null = null;
    let unsubTouch: (() => void) | null = null;

    async function mountBackend() {
      const host = canvasHostRef.current;
      if (!host) return;

      const active = activeAvatar;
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
        activeBackend.setGameMode?.(gaming.current);
        backendRef.current = activeBackend;
        presence.current = startPresence(
          activeBackend,
          (meter) => gaming.current || remoteGame.current ? Promise.resolve(null) : invoke<Sample>("sample_presence", { meter }),
          () => arbiterRef.current.resolve(),
          () => lip.current,
          () => {
            click.current = null;
            stopReaction.current?.();
            stopReaction.current = null;
            const id = heldPointerRef.current;
            heldPointerRef.current = null;
            const target = host.parentElement;
            if (id !== null && target?.hasPointerCapture?.(id)) target.releasePointerCapture(id);
            arbiterRef.current.cancelTouch();
          },
          () => arbiterRef.current.cue(),
          setSuspended,
        );
        unsubTouch =
          activeBackend.onTouchReaction?.((ev) => {
            arbiterRef.current.pulseTouchReaction(mapReactionToAvatarState(ev));
            setAvatarState(arbiterRef.current.resolve());
            void emit("companion-touch-reaction", ev).catch(() => {});
          }) ?? null;
        setUsingWebGl(true);
      } catch {
        activeBackend?.dispose();
        if (cancelled) return;
        backendRef.current = null;
        setUsingWebGl(false);
      }
    }

    void mountBackend();
    return () => {
      cancelled = true;
      presence.current?.stop();
      presence.current = null;
      stopReaction.current?.();
      unsubTouch?.();
      activeBackend?.dispose();
      if (backendRef.current === activeBackend) backendRef.current = null;
    };
  }, [live2dStatus, activeAvatar, pet]);

  const toModelPoint = (e: React.PointerEvent<HTMLDivElement>): [number, number] => {
    const rect = e.currentTarget.getBoundingClientRect();
    const cssX = (e.clientX - rect.left) * (e.currentTarget.offsetWidth / rect.width || 1);
    const cssY = (e.clientY - rect.top) * (e.currentTarget.offsetHeight / rect.height || 1);
    return backendRef.current ? backendRef.current.canvasToModel(cssX, cssY) : [cssX, cssY];
  };

  const handlePointerDown = async (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !applied) return;
    const backend = backendRef.current;
    if (backend) {
      const [mx, my] = toModelPoint(e);
      if (heldPointerRef.current !== null) {
        click.current = null;
        if (claimedTouch.current) backend.touch("cancel", mx, my);
        presence.current?.react(null);
        arbiterRef.current.cancelTouch();
        heldPointerRef.current = null;
        return;
      }
      const rect = e.currentTarget.getBoundingClientRect();
      const zone = touchZone((e.clientX - rect.left) / rect.width, (e.clientY - rect.top) / rect.height);
      const claimed = zone !== "headpat" && backend.touch("down", mx, my);
      if (claimed || zone) {
        stopReaction.current?.();
        stopReaction.current = null;
        claimedTouch.current = claimed;
        click.current = pack ? { x: e.clientX, y: e.clientY, revision: pack.revision, id: pack.id, compact: applied.compact } : null;
        presence.current?.react(zone ?? "poke");
        if (!claimed) {
          if (zone === "poke") backend.poke(mx, my, 1);
          void emit("companion-touch-reaction", {
            kind: zone === "headpat" ? "tap" : "poke", partId: zone, count: 1,
            expression: zone === "headpat" ? "smile" : "surprised",
          }).catch(() => {});
        }
        heldPointerRef.current = e.pointerId;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // synthetic test pointer
        }
        e.preventDefault();
        return;
      }
      // Unclaimed space belongs exclusively to native window dragging.
    }

    try {
      const win = getCurrentWindow();
      await win.startDragging();
      if (settings) {
        const pos = await win.outerPosition();
        await saveSettings({ ...(await getSettings()), avatarLeft: pos.x, avatarTop: pos.y });
      }
    } catch {
      // Wayland / non-Tauri fallback
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (heldPointerRef.current !== e.pointerId || !backendRef.current) return;
    const [mx, my] = toModelPoint(e);
    if (click.current && Math.hypot(e.clientX - click.current.x, e.clientY - click.current.y) > TAP_SLOP_PX) click.current = null;
    if (claimedTouch.current) backendRef.current.touch("move", mx, my);
  };

  const handlePointerEnd = (
    e: React.PointerEvent<HTMLDivElement>,
    phase: "up" | "cancel"
  ) => {
    if (heldPointerRef.current !== e.pointerId || !backendRef.current) return;
    const [mx, my] = toModelPoint(e);
    if (claimedTouch.current) backendRef.current.touch(phase, mx, my);
    const start = click.current;
    click.current = null;
    if (phase === "up" && start && pack && start.compact === applied?.compact && start.id === pack.id && start.revision === pack.revision &&
        Math.hypot(e.clientX - start.x, e.clientY - start.y) <= TAP_SLOP_PX) {
      stopReaction.current = reactToPack(pack, backendRef.current);
    }
    if (phase === "cancel") {
      presence.current?.react(null);
      arbiterRef.current.cancelTouch();
    }
    heldPointerRef.current = null;
  };

  return (
    <div
      onPointerDown={(e) => void handlePointerDown(e)}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => handlePointerEnd(e, "up")}
      onLostPointerCapture={(e) => handlePointerEnd(e, "cancel")}
      style={!applied ? { visibility: "hidden" } : applied.compact
        ? { transform: "scale(0.66)", transformOrigin: "bottom center" } : undefined}
      onPointerCancel={(e) => handlePointerEnd(e, "cancel")}
      className="relative w-screen h-screen bg-transparent select-none cursor-grab active:cursor-grabbing flex flex-col items-center justify-end overflow-hidden"
    >
      <div className="hud-overlay">
        {pet && badge && <div className="hud-badge">{badge}</div>}
        {rings && <HudRings data={data} paused={paused} />}
      </div>
      <div ref={canvasHostRef} className={pet && usingWebGl ? "w-full h-full" : "hidden"} />
      {pet && !usingWebGl && activeAvatar?.previewImageUrl && (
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
      {pet && !usingWebGl && !activeAvatar?.previewImageUrl && (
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
