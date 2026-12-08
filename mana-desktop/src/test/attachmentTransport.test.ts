import { afterEach, describe, expect, it, vi } from "vitest";
import { ManaBackendClient } from "../api/backendClient";

const documents = ["/documents/team plan.docx", "/documents/budget.xlsx"];
const sessionId = "attachment-chat";

describe("Tauri attachment transport", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("preflights document paths in the same authenticated session used by the reply stream", async () => {
    const pending = { status: "pending", requestIds: ["approval-1"] };
    const approved = { status: "approved", requestIds: [] };
    const final = { type: "final", reply: "I reviewed the documents." };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(pending))
      .mockResolvedValueOnce(Response.json(approved))
      .mockResolvedValueOnce(new Response(JSON.stringify(final) + "\n"));
    vi.stubGlobal("fetch", fetch);
    const client = new ManaBackendClient("http://127.0.0.1:5005", "launcher-key");
    const signal = new AbortController().signal;
    const onEvent = vi.fn();
    const images = ["data:image/png;base64,AA==", "data:image/jpeg;base64,AQ=="];

    await expect(client.preflightDocumentAttachments(documents, sessionId, signal)).resolves.toEqual(pending);
    await expect(client.preflightDocumentAttachments(documents, sessionId, signal)).resolves.toEqual(approved);
    await client.streamReply({ message: "", sessionId, documents, images }, onEvent, signal);

    const headers = { "Content-Type": "application/json", "x-admin-token": "launcher-key" };
    expect(fetch).toHaveBeenNthCalledWith(1, "http://127.0.0.1:5005/documents/preflight", {
      method: "POST", headers, body: JSON.stringify({ documents, sessionId }), signal,
    });
    expect(fetch).toHaveBeenNthCalledWith(3, "http://127.0.0.1:5005/reply/stream", {
      method: "POST", headers,
      body: JSON.stringify({
        text: "", sessionId, images,
        documents, requireDocumentApproval: true, source: "typed",
      }),
      signal,
    });
    expect(onEvent).toHaveBeenCalledExactlyOnceWith(final);
  });

  it("uses the backend's one-time approval and deny decisions from Tasks", async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ ok: true })));
    vi.stubGlobal("fetch", fetch);
    const client = new ManaBackendClient("http://127.0.0.1:5005", "launcher-key");

    await client.decideApproval("approval-1", true);
    await client.decideApproval("approval-2", false);

    const headers = { "Content-Type": "application/json", "x-admin-token": "launcher-key" };
    expect(fetch).toHaveBeenNthCalledWith(1, "http://127.0.0.1:5005/approvals/approval-1/decide", {
      method: "POST", headers, body: JSON.stringify({ decision: "allow-once" }),
    });
    expect(fetch).toHaveBeenNthCalledWith(2, "http://127.0.0.1:5005/approvals/approval-2/decide", {
      method: "POST", headers, body: JSON.stringify({ decision: "deny" }),
    });
  });

  it("sends all ten images in order while preserving the legacy single-image payload", async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(new Response('{"type":"final"}')));
    vi.stubGlobal("fetch", fetch);
    const client = new ManaBackendClient();
    const images = Array.from({ length: 10 }, (_, index) => `data:image/png;base64,${btoa(String(index))}`);
    const legacyImage = "data:image/png;base64,/w==";

    await client.streamReply({ message: "Compare these", images, imageBase64: legacyImage }, vi.fn());
    await client.streamReply({ message: "Describe this", images: [], imageBase64: legacyImage }, vi.fn());

    const plural = JSON.parse(fetch.mock.calls[0][1].body);
    expect(plural).toEqual({ text: "Compare these", images, source: "typed" });
    const singular = JSON.parse(fetch.mock.calls[1][1].body);
    expect(singular).toEqual({ text: "Describe this", image: legacyImage, source: "typed" });
  });

  it("rejects too many images or files and requests over the JSON byte limit before sending", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const client = new ManaBackendClient();

    await expect(client.streamReply({ message: "", images: Array(11).fill("AA==") }, vi.fn()))
      .rejects.toThrow("up to 10 images");
    const oversizedFiles = Array.from({ length: 11 }, (_, index) => `/documents/notes-${index}.md`);
    await expect(client.preflightDocumentAttachments(oversizedFiles, sessionId)).rejects.toThrow("up to 10 files");
    await expect(client.streamReply({ message: "", sessionId, documents: oversizedFiles }, vi.fn()))
      .rejects.toThrow("up to 10 files");
    const image = `data:image/png;base64,${"A".repeat(4 * 1024 * 1024)}`;
    await expect(client.streamReply({ message: "", images: Array(4).fill(image) }, vi.fn()))
      .rejects.toThrow("too large");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("delivers final approval errors to the composer without requiring a trailing newline", async () => {
    const error = { type: "final", error: "Document approval is required." };
    const fetch = vi.fn().mockResolvedValue(new Response("invalid line\n" + JSON.stringify(error)));
    vi.stubGlobal("fetch", fetch);
    const client = new ManaBackendClient();
    const onEvent = vi.fn();

    await client.streamReply({ message: "", sessionId, documents }, onEvent);

    expect(onEvent).toHaveBeenCalledExactlyOnceWith(error);
  });
});
