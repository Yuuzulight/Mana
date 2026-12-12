import { afterEach, expect, it, vi } from "vitest";
import { ManaBackendClient } from "../api/backendClient";
import type { AttachmentCitation } from "../types/attachmentCitation";

afterEach(() => vi.unstubAllGlobals());

it("reopens a bounded page of saved chat turns with attachment citations intact", async () => {
  const citation: AttachmentCitation = {
    id: "A1", filename: "notes.pdf", kind: "pdf", page: 2, excerpt: "Saved source excerpt",
  };
  const turn = {
    user: "Summarize the notes",
    assistant: "The notes describe the plan.",
    attachmentCitations: [citation],
    versions: [{ assistant: "Earlier answer", attachmentCitations: [citation] }],
  };
  const fetch = vi.fn().mockResolvedValue(Response.json({
    turns: [null, { role: "event", text: "Task completed" }, turn], nextBefore: 2, total: 5,
  }));
  vi.stubGlobal("fetch", fetch);
  const client = new ManaBackendClient("http://127.0.0.1:5005", "launcher-key");

  await expect(client.getSessionDetail("chat/1", 3)).resolves.toEqual({ sessionId: "chat/1", recentTurns: [turn] });

  expect(fetch).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:5005/sessions/chat%2F1/turns?limit=3", {
    headers: { "x-admin-token": "launcher-key" },
  });
});
