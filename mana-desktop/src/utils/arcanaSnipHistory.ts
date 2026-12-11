import { useCallback, useState } from "react";

export const MAX_SNIPS_PER_TAB = 8;
const MAX_SNIPS_PER_SESSION = 24;
const MAX_SESSION_BYTES = 32 * 1024 * 1024;

export interface ArcanaSnip {
  id: number;
  tabId: string;
  tabNumber: number;
  title: string;
  name: string;
  file: File;
}

interface SnipHistory {
  sessionId: string | null;
  nextId: number;
  snips: ArcanaSnip[];
}

export function useArcanaSnipHistory() {
  const [history, setHistory] = useState<SnipHistory>({ sessionId: null, nextId: 1, snips: [] });

  const setSession = useCallback((sessionId: string | null) => {
    setHistory((state) => state.sessionId === sessionId ? state : { sessionId, nextId: 1, snips: [] });
  }, []);

  const add = useCallback((sessionId: string, incoming: Omit<ArcanaSnip, "id" | "name">) => {
    setHistory((state) => {
      if (state.sessionId !== sessionId || incoming.file.size > MAX_SESSION_BYTES) return state;
      const tabSnips = state.snips.filter((snip) => snip.tabId === incoming.tabId);
      const oldestInTab = tabSnips.length >= MAX_SNIPS_PER_TAB ? tabSnips[0].id : null;
      const snip = { ...incoming, id: state.nextId, name: `Selection ${state.nextId}` };
      const snips = [...state.snips.filter((entry) => entry.id !== oldestInTab), snip];
      let bytes = snips.reduce((sum, entry) => sum + entry.file.size, 0);
      while (snips.length > MAX_SNIPS_PER_SESSION || bytes > MAX_SESSION_BYTES) {
        bytes -= snips.shift()!.file.size;
      }
      return { ...state, snips, nextId: state.nextId + 1 };
    });
  }, []);

  const rename = (id: number, name: string) => {
    setHistory((state) => ({
      ...state,
      snips: state.snips.map((snip) => snip.id === id ? { ...snip, name: name.slice(0, 80) } : snip),
    }));
  };

  const remove = (id: number) => {
    setHistory((state) => ({ ...state, snips: state.snips.filter((snip) => snip.id !== id) }));
  };

  return { ...history, setSession, add, rename, remove };
}

export type ArcanaSnipHistory = ReturnType<typeof useArcanaSnipHistory>;

export function arcanaSnipFile(snip: ArcanaSnip): File {
  const name = snip.name.trim().replace(/[\\/:*?"<>|]/g, "_") || `Selection ${snip.id}`;
  return new File([snip.file], `${name}.png`, { type: "image/png" });
}
