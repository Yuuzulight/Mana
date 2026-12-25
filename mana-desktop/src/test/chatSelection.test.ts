import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useChatSelection } from "../utils/useChatSelection";

it.each([true, false])("deletes only the still-selected transcript (switch = %s)", async switched => {
  let complete!: () => void;
  const client = {
    deleteSession: vi.fn(() => new Promise<void>(resolve => { complete = resolve; })),
    getSessionDetail: async (id: string) => ({ recentTurns: [{ user: id, assistant: "reply" }] }),
  };
  const stop = vi.fn();
  const { result } = renderHook(() => useChatSelection(client, stop));
  await act(() => result.current.selectSession("A"));
  const deleting = result.current.deleteSession("A");
  if (switched) await act(() => result.current.selectSession("B"));
  expect(result.current.activeSessionId).toBe(switched ? "B" : "A");
  await act(async () => { complete(); await deleting; });
  expect(result.current.activeSessionId).toBe(switched ? "B" : undefined);
  expect(result.current.turns.map(t => t.user)).toEqual(switched ? ["B"] : []);
  expect(stop).toHaveBeenCalledTimes(2);
  expect(client.deleteSession).toHaveBeenCalledTimes(1);
});
