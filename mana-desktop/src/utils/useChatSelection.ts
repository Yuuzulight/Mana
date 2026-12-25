import { useRef, useState } from "react";
import type { ChatTurn } from "../types/mana";

interface Client {
  getSessionDetail(id: string): Promise<{ recentTurns: ChatTurn[] }>;
  deleteSession(id: string): Promise<void>;
}

export function useChatSelection(client: Client, stopReply: () => void) {
  const [activeSessionId, setActiveSessionId] = useState<string>();
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const selection = useRef<{ id?: string }>({});

  function assignSession(id?: string) {
    selection.current = { id };
    setActiveSessionId(id);
    return selection.current;
  }

  async function selectSession(id?: string) {
    stopReply();
    const request = assignSession(id);
    setTurns([]);
    if (!id) return;
    try {
      const detail = await client.getSessionDetail(id);
      if (selection.current === request) setTurns(detail.recentTurns ?? []);
    } catch {
      // Keep the empty transcript without disturbing a later selection.
    }
  }

  async function deleteSession(id: string) {
    await client.deleteSession(id);
    if (selection.current.id === id) await selectSession();
  }

  return { activeSessionId, turns, setTurns, assignSession, selectSession, deleteSession };
}
