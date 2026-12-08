import { cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "../App";
import { resetBackgroundTasksForTests } from "../api/backgroundTasks";
import { ManaBackendClient } from "../api/backendClient";

const { encodeImage, openDialog } = vi.hoisted(() => ({
  encodeImage: vi.fn(async (file: File) => `data:image/jpeg;base64,${btoa(file.name)}`),
  openDialog: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("../utils/chatAttachmentImage", async (importOriginal) => ({
  ...await importOriginal<typeof import("../utils/chatAttachmentImage")>(),
  encodeChatImage: encodeImage,
}));

beforeEach(() => {
  vi.spyOn(ManaBackendClient.prototype, "getDesktopControlStatus").mockRejectedValue(new Error("No desktop control in this test"));
  vi.spyOn(ManaBackendClient.prototype, "listSessions").mockResolvedValue([]);
  vi.spyOn(ManaBackendClient.prototype, "getBackgroundTasks").mockResolvedValue({ tasks: [] });
  vi.spyOn(ManaBackendClient.prototype, "getEditorProposals").mockResolvedValue({ proposals: [] });
  openDialog.mockReset();
  encodeImage.mockClear();
});

afterEach(() => {
  cleanup();
  resetBackgroundTasksForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const messageInput = () => screen.getByPlaceholderText(/Message Mana/);
const send = () => fireEvent.click(screen.getByRole("button", { name: "Send" }));
const draftStrip = () => screen.getByRole("list", { name: "Draft attachments" });
const png = (name: string) => new File(["mock raster"], name, { type: "image/png" });

function pasteImage(file: File, text = "") {
  const event = createEvent.paste(messageInput(), {
    clipboardData: {
      getData: (type: string) => type === "text/plain" ? text : "",
      items: [{ kind: "file", type: file.type, getAsFile: () => file }],
      files: [file],
    },
  });
  fireEvent(messageInput(), event);
  return event.defaultPrevented;
}

it.each([false, true])("saves and reopens a new chat when the first message includes an image: %s", async (withImage) => {
  vi.mocked(ManaBackendClient.prototype.listSessions).mockRestore();
  let savedSessionId: string | undefined;
  const savedTurn = { user: "Original message", assistant: "Saved reply." };
  const stream = vi.spyOn(ManaBackendClient.prototype, "streamReply")
    .mockImplementation(async ({ sessionId }, onEvent) => {
      savedSessionId = sessionId;
      onEvent({ type: "final", reply: savedTurn.assistant });
    });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (path === "/sessions") {
      return Response.json({ sessions: savedSessionId ? [{ sessionId: savedSessionId, name: "Saved conversation" }] : [] });
    }
    if (path === `/sessions/${savedSessionId}/turns`) return Response.json({ turns: [savedTurn] });
    return new Response(null, { status: 404 });
  }));

  render(<App />);
  if (withImage) {
    pasteImage(png("new-chat.png"));
    await waitFor(() => expect(draftStrip().querySelector("img")).toBeInTheDocument());
  }
  fireEvent.change(messageInput(), { target: { value: savedTurn.user } });
  send();
  expect(await screen.findByText(savedTurn.assistant)).toBeVisible();
  expect(savedSessionId).toEqual(expect.any(String));
  expect(stream.mock.calls[0][0].images?.length ?? 0).toBe(withImage ? 1 : 0);
  const conversation = await screen.findByText("Saved conversation");
  fireEvent.click(screen.getByRole("button", { name: "New Chat" }));
  expect(screen.queryByText(savedTurn.assistant)).not.toBeInTheDocument();

  fireEvent.click(conversation);
  expect(await screen.findByText(savedTurn.assistant)).toBeVisible();
  fireEvent.change(messageInput(), { target: { value: "Follow-up message" } });
  send();
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
  expect(stream.mock.calls[1][0].sessionId).toBe(savedSessionId);
});

it("branches through the saved timestamp of a freshly streamed reply", async () => {
  const turnAt = "2026-12-08T04:00:00.000Z";
  const turn = { at: turnAt, user: "Branch from this question", assistant: "Saved answer." };
  let sourceSession: string | undefined;
  vi.spyOn(ManaBackendClient.prototype, "streamReply").mockImplementation(async ({ sessionId }, onEvent) => {
    sourceSession = sessionId;
    onEvent({ type: "final", reply: turn.assistant, turnAt });
  });
  const fetch = vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (path === `/sessions/${sourceSession}/fork`) return Response.json({ sessionId: "branch" });
    if (path === "/sessions/branch/turns") return Response.json({ turns: [turn] });
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);

  render(<App />);
  fireEvent.change(messageInput(), { target: { value: turn.user } });
  send();
  fireEvent.click(await screen.findByRole("button", { name: "Branch" }));
  expect(await screen.findByText("Chat · branch")).toBeVisible();
  expect(fetch).toHaveBeenCalledWith(`http://127.0.0.1:5005/sessions/${sourceSession}/fork`, expect.objectContaining({
    body: JSON.stringify({ turnAt }),
    method: "POST",
  }));
});

it("keeps ten files and ten images pending approval, then sends them once on explicit retry", async () => {
  let approved = false;
  const documents = ["/work/budget.xlsx", "/work/example.tsx", ...Array.from({ length: 8 }, (_, i) => `/work/notes-${i}.md`)];
  const images = Array.from({ length: 10 }, (_, i) => png(`preview-${i}.png`));
  openDialog.mockResolvedValue(documents);
  const preflight = vi.spyOn(ManaBackendClient.prototype, "preflightDocumentAttachments")
    .mockImplementation(async () => ({ status: approved ? "approved" : "pending", requestIds: approved ? [] : ["review-1"] }));
  const stream = vi.spyOn(ManaBackendClient.prototype, "streamReply")
    .mockImplementation(async (_draft, onEvent) => onEvent({ type: "final", reply: "Here is the summary." }));
  vi.spyOn(ManaBackendClient.prototype, "getApprovals").mockImplementation(async () => ({
    pending: approved ? [] : [{ id: "review-1", tool: "document-read", summary: "Review attached documents" }],
  }));
  const decide = vi.spyOn(ManaBackendClient.prototype, "decideApproval").mockImplementation(async () => { approved = true; });

  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Attach documents or audio" }));
  expect(await screen.findByText("example.tsx")).toBeInTheDocument();
  expect(openDialog).toHaveBeenCalledWith(expect.objectContaining({
    multiple: true,
    filters: expect.arrayContaining([expect.objectContaining({
      extensions: expect.arrayContaining(["pdf", "docx", "xlsx", "pptx", "csv", "txt", "md", "tsx", "html", "wav", "mp3", "m4a"]),
    })]),
  }));
  fireEvent.change(screen.getByLabelText("Attach images"), { target: { files: images } });
  await waitFor(() => expect(draftStrip().querySelectorAll("img")).toHaveLength(10));
  fireEvent.change(messageInput(), { target: { value: "Summarize these attachments" } });

  send();
  expect(await screen.findByText("Approve document access in Tasks, then send this draft again.")).toBeVisible();
  expect(stream).not.toHaveBeenCalled();
  expect(messageInput()).toHaveValue("Summarize these attachments");
  expect(within(draftStrip()).getAllByRole("listitem")).toHaveLength(20);

  fireEvent.click(screen.getByRole("button", { name: "Review approvals" }));
  fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
  await waitFor(() => expect(decide).toHaveBeenCalledWith("review-1", true));
  expect(stream).not.toHaveBeenCalled();

  // Approval does not send on its own. A double click during the explicit
  // retry must still submit a single reply and reuse the same approval scope.
  const button = screen.getByRole("button", { name: "Send" });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(await screen.findByText("Here is the summary.")).toBeVisible();
  const sessionId = preflight.mock.calls[0][1];
  expect(sessionId).toEqual(expect.any(String));
  expect(preflight.mock.calls.map(([paths, session]) => [paths, session])).toEqual([
    [documents, sessionId],
    [documents, sessionId],
  ]);
  expect(stream).toHaveBeenCalledTimes(1);
  expect(stream.mock.calls[0][0]).toEqual(expect.objectContaining({
    sessionId,
    message: "Summarize these attachments",
    documents,
    images: images.map(({ name }) => `data:image/jpeg;base64,${btoa(name)}`),
  }));
  expect(screen.queryByRole("list", { name: "Draft attachments" })).not.toBeInTheDocument();
  expect(messageInput()).toHaveValue("");

  pasteImage(png("next-draft.png"));
  await waitFor(() => expect(draftStrip().querySelector("img")).toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: "Regenerate" }));
  await waitFor(() => expect(stream).toHaveBeenCalledTimes(2));
  expect(stream.mock.calls[1][0]).not.toHaveProperty("documents");
  expect(stream.mock.calls[1][0]).not.toHaveProperty("images");
  expect(within(draftStrip()).getByText("next-draft.png")).toBeVisible();
  expect(preflight).toHaveBeenCalledTimes(2);
});

it("keeps mixed attachment drafts when the backend rejects a stream or the stream ends before final", async () => {
  openDialog.mockResolvedValue(["/work/review.pdf"]);
  vi.spyOn(ManaBackendClient.prototype, "preflightDocumentAttachments")
    .mockResolvedValue({ status: "approved", requestIds: [] });
  const stream = vi.spyOn(ManaBackendClient.prototype, "streamReply")
    .mockImplementationOnce(async (_draft, onEvent) => onEvent({
      type: "final", error: "Document approval is required. Review the attachment and try sending again.",
    }))
    .mockResolvedValueOnce(undefined);
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Attach documents or audio" }));
  await screen.findByText("review.pdf");
  pasteImage(png("capture.png"));
  await waitFor(() => expect(draftStrip().querySelector("img")).toBeInTheDocument());

  send();
  expect(await screen.findByRole("alert")).toHaveTextContent("Document approval is required");
  expect(stream.mock.calls[0][0].message).toBe("");
  expect(within(draftStrip()).getAllByRole("listitem")).toHaveLength(2);
  expect(screen.queryByText("Shared documents and images")).not.toBeInTheDocument();

  send();
  expect(await screen.findByRole("alert")).toHaveTextContent("The reply ended before Mana finished");
  expect(stream).toHaveBeenCalledTimes(2);
  expect(within(draftStrip()).getAllByRole("listitem")).toHaveLength(2);
});

it("combines multi-select and sequential image pastes, with individual removal and text paste preserved", async () => {
  render(<App />);
  const files = Array.from({ length: 8 }, (_, i) => png(`image-${i}.png`));
  fireEvent.change(screen.getByLabelText("Attach images"), { target: { files } });
  expect(pasteImage(png("ninth.png"))).toBe(true);
  expect(pasteImage(png("tenth.png"))).toBe(true);
  expect(pasteImage(png("over-limit.png"))).toBe(true);

  expect(await screen.findByRole("alert")).toHaveTextContent("You can attach up to 10 images per message.");
  await waitFor(() => expect(draftStrip().querySelectorAll("img")).toHaveLength(10));
  expect(screen.queryByText("over-limit.png")).not.toBeInTheDocument();
  expect(encodeImage).toHaveBeenCalledTimes(10);

  expect(pasteImage(png("text-paste-image.png"), "Normal text paste")).toBe(false);
  expect(screen.queryByText("text-paste-image.png")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Remove image image-1.png" }));
  expect(within(draftStrip()).getAllByRole("listitem")).toHaveLength(9);
  expect(pasteImage(png("replacement.png"))).toBe(true);
  expect(await screen.findByText("replacement.png")).toBeInTheDocument();
  await waitFor(() => expect(draftStrip().querySelectorAll("img")).toHaveLength(10));
});

it("shares file slots between audio and documents and sends audio only after approval", async () => {
  const textFiles = ["/work/brief.pdf", "/work/outline.md", ...Array.from({ length: 6 }, (_, i) => `/work/notes-${i}.md`)];
  openDialog
    .mockResolvedValueOnce([
      "/work/interview.WAV", "/work/notes.mp3", "/work/followup.m4a",
      ...textFiles, "/work/overflow.txt",
    ])
    .mockResolvedValueOnce(["/work/followup.m4a"]);
  const preflight = vi.spyOn(ManaBackendClient.prototype, "preflightDocumentAttachments")
    .mockResolvedValueOnce({ status: "pending", requestIds: ["audio-approval"] })
    .mockResolvedValueOnce({ status: "approved", requestIds: [] });
  const stream = vi.spyOn(ManaBackendClient.prototype, "streamReply")
    .mockImplementation(async (_draft, onEvent) => onEvent({ type: "final", reply: "Audio and documents summarized." }));

  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Attach documents or audio" }));
  expect(await screen.findByText("interview.WAV")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("You can attach up to 2 audio files per message.");
  expect(screen.getByRole("alert")).toHaveTextContent("Documents and audio share 10 attachment slots per message.");
  expect(within(draftStrip()).getAllByText("Transcribe locally")).toHaveLength(2);
  expect(within(draftStrip()).getAllByRole("listitem")).toHaveLength(10);
  expect(screen.getByText("Background analysis accepts up to 4 files.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Analyze files in background" })).not.toBeInTheDocument();
  expect(screen.queryByText("followup.m4a")).not.toBeInTheDocument();
  expect(screen.queryByText("overflow.txt")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Remove audio notes.mp3" }));
  fireEvent.click(screen.getByRole("button", { name: "Attach documents or audio" }));
  expect(await screen.findByText("followup.m4a")).toBeInTheDocument();
  expect(within(draftStrip()).getAllByRole("listitem")).toHaveLength(10);
  expect(screen.queryByText("notes.mp3")).not.toBeInTheDocument();

  send();
  expect(await screen.findByText("Approve file access in Tasks, then send this draft again.")).toBeVisible();
  expect(stream).not.toHaveBeenCalled();
  expect(within(draftStrip()).getAllByRole("listitem")).toHaveLength(10);

  send();
  expect(await screen.findByText("Audio and documents summarized.")).toBeVisible();
  const documents = ["/work/interview.WAV", ...textFiles, "/work/followup.m4a"];
  const sessionId = preflight.mock.calls[0][1];
  expect(preflight.mock.calls.map(([files, session]) => [files, session])).toEqual([
    [documents, sessionId], [documents, sessionId],
  ]);
  expect(stream).toHaveBeenCalledTimes(1);
  expect(stream.mock.calls[0][0]).toEqual(expect.objectContaining({ message: "", documents, sessionId }));
  expect(screen.queryByRole("list", { name: "Draft attachments" })).not.toBeInTheDocument();
});
