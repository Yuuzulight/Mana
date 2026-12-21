import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ManaAvatarBackend } from "./avatar/types";

export interface Pack {
  id: string;
  revision: string;
  error: string | null;
  manifest: {
    name: string;
    avatar: string;
    actions: ("nod" | "tilt" | "shake" | "hop")[];
    voice: string;
  } | null;
}

export interface Catalog {
  root: string;
  entries: Pack[];
  error?: string;
}

// Two identical samples debounce editor saves. Never overlap filesystem scans.
export function watchPacks(scan: () => Promise<Catalog>, publish: (value: Catalog) => void) {
  let previous = "";
  let published = "";
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  async function sample() {
    const value = await scan().catch(error => ({ root: "", entries: [], error: String(error) }));
    if (stopped) return;
    const key = JSON.stringify(value);
    if (key === previous && key !== published) {
      published = key;
      publish(value);
    }
    previous = key;
    timer = setTimeout(sample, key === published ? 1500 : 300);
  }
  void sample();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

const activeKey = "mana.pack.active";
const enabledKey = (id: string) => "mana.pack.enabled." + id;
export const enabled = (id: string) => localStorage.getItem(enabledKey(id)) === "1";

export function reconcile(entries: Pack[]) {
  const id = localStorage.getItem(activeKey);
  const active = entries.find(p => p.id === id && p.manifest && !p.error && enabled(p.id));
  if (id && !active) localStorage.removeItem(activeKey);
  return active;
}

const errorKey = "mana.pack.playbackError";
const errorEvent = "mana-pack-playback";
const errorPrefix = (pack: Pack) => pack.id + ":" + pack.revision + ":";

function reportPlayback(pack: Pack, error?: string) {
  if (error) localStorage.setItem(errorKey, errorPrefix(pack) + error);
  else localStorage.removeItem(errorKey);
  window.dispatchEvent(new Event(errorEvent));
}

export function usePackReaction(pack?: Pack) {
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    stop.current?.();
    stop.current = null;
  }, [pack?.id, pack?.revision]);
  return stop;
}

export function usePacks() {
  const [catalog, setCatalog] = useState<Catalog>();
  const [, refresh] = useState(0);
  const sync = () => refresh(n => n + 1);
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    window.addEventListener("storage", sync);
    window.addEventListener(errorEvent, sync);
    const stop = watchPacks(() => invoke<Catalog>("content_packs"), setCatalog);
    return () => {
      stop();
      window.removeEventListener("storage", sync);
      window.removeEventListener(errorEvent, sync);
    };
  }, []);
  const selected = localStorage.getItem(activeKey);
  const active = catalog?.entries.find(p => p.id === selected && p.manifest && !p.error && enabled(p.id));
  useEffect(() => {
    if (catalog) reconcile(catalog.entries);
  }, [catalog]);
  function change(id: string, operation: "enable" | "disable" | "apply") {
    if (operation === "apply") localStorage.setItem(activeKey, id);
    else localStorage.setItem(enabledKey(id), operation === "enable" ? "1" : "0");
    if (catalog) reconcile(catalog.entries);
    sync();
  }
  const stored = localStorage.getItem(errorKey);
  const playbackError = active && stored?.startsWith(errorPrefix(active))
    ? stored.slice(errorPrefix(active).length) : undefined;
  return { catalog, active, change, playbackError };
}

export function reactToPack(pack: Pack, backend: ManaAvatarBackend) {
  let stopped = false;
  let audio: HTMLAudioElement | undefined;
  let url: string | undefined;
  const timers = pack.manifest?.actions.map((action, i) =>
    setTimeout(() => backend.act(action), i * 1000)
  );
  if (pack.manifest?.voice) {
    void invoke<ArrayBuffer>("pack_audio", { id: pack.id, revision: pack.revision }).then(bytes => {
      if (stopped) return;
      url = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
      audio = new Audio(url);
      return audio.play().then(() => {
        if (!stopped) reportPlayback(pack);
      });
    }).catch(error => {
      if (!stopped) reportPlayback(pack, "Reaction playback failed: " + String(error));
    });
  }
  return () => {
    stopped = true;
    timers?.forEach(timer => clearTimeout(timer));
    audio?.pause();
    if (url) URL.revokeObjectURL(url);
  };
}
