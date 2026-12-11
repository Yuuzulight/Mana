import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "../App";
import { resetBackgroundTasksForTests } from "../api/backgroundTasks";
import { ManaBackendClient } from "../api/backendClient";
import { TasksAndProposalsPanel } from "../components/TasksAndProposalsPanel";
import type { BackgroundTask } from "../types/mana";

const openDialog = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("../utils/chatAttachmentImage", async (load) => ({
  ...await load<typeof import("../utils/chatAttachmentImage")>(),
  encodeChatImage: vi.fn(async () => "data:image/jpeg;base64,YmF0Y2g="),
}));

beforeEach(() => {
  openDialog.mockReset();
  vi.spyOn(ManaBackendClient.prototype, "listSessions").mockResolvedValue([]);
  vi.spyOn(ManaBackendClient.prototype, "getDesktopControlStatus").mockRejectedValue(new Error("Not in this test"));
  vi.spyOn(ManaBackendClient.prototype, "getEditorProposals").mockResolvedValue({ proposals: [] });
});

afterEach(() => {
  cleanup();
  resetBackgroundTasksForTests();
  vi.restoreAllMocks();
});

const running: BackgroundTask = {
  id: "attachment-batch:job",
  kind: "attachment-batch",
  title: "Analyze 2 files",
  status: "running",
  progress: { done: 1, total: 2, unit: "files" },
  currentAction: "Analyzing file 2 of 2",
  canCancel: true,
};

it("queues an approved batch without sending a chat turn and can stop it in Tasks", async () => {
  const documents = ["/work/memo.txt", "/work/interview.wav"];
  openDialog.mockResolvedValue(documents);
  let approved = false;
  let tasks: BackgroundTask[] = [];
  vi.spyOn(ManaBackendClient.prototype, "getBackgroundTasks").mockImplementation(async () => ({ tasks }));
  vi.spyOn(ManaBackendClient.prototype, "getApprovals").mockImplementation(async () => ({
    pending: approved ? [] : [{ id: "batch-approval", summary: "Read files for local analysis" }],
  }));
  const decideApproval = vi.spyOn(ManaBackendClient.prototype, "decideApproval")
    .mockImplementation(async () => { approved = true; });
  const start = vi.spyOn(ManaBackendClient.prototype, "startAttachmentBatch").mockImplementation(async () => {
    if (!approved) return { status: "pending", requestIds: ["batch-approval"] };
    tasks = [running];
    return { status: "started", taskId: running.id };
  });
  const streamReply = vi.spyOn(ManaBackendClient.prototype, "streamReply").mockResolvedValue(undefined);
  const cancel = vi.spyOn(ManaBackendClient.prototype, "cancelBackgroundTask").mockImplementation(async () => {
    tasks = [{ ...running, status: "cancelled", canCancel: false }];
  });

  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Attach documents or audio" }));
  await screen.findByText("memo.txt");
  fireEvent.change(screen.getByLabelText("Attach images"), { target: {
    files: [new File(["synthetic"], "next-chat.png", { type: "image/png" })],
  } });
  const composer = screen.getByPlaceholderText(/Message Mana/);
  fireEvent.change(composer, { target: { value: "Compare the findings" } });
  fireEvent.click(screen.getByRole("button", { name: "Analyze files in background" }));

  expect(await screen.findByText("Approve file access in Tasks, then start the background analysis again.")).toBeVisible();
  expect(screen.getByText("memo.txt")).toBeVisible();
  expect(screen.getByText("interview.wav")).toBeVisible();
  expect(composer).toHaveValue("Compare the findings");
  expect(streamReply).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Review approvals" }));
  fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
  await waitFor(() => expect(decideApproval).toHaveBeenCalledWith("batch-approval", true));
  expect(start).toHaveBeenCalledTimes(1);
  const retry = screen.getByRole("button", { name: "Analyze files in background" });
  fireEvent.click(retry);
  fireEvent.click(retry);
  const card = await screen.findByRole("region", { name: "Task: Analyze 2 files" });
  expect(within(card).getByText("1 of 2 files")).toBeVisible();
  expect(start).toHaveBeenCalledTimes(2);
  expect(start.mock.calls[1][0]).toEqual(start.mock.calls[0][0]);
  expect(start.mock.calls[0][0]).toEqual(expect.objectContaining({ documents, prompt: "Compare the findings" }));
  expect(streamReply).not.toHaveBeenCalled();
  expect(screen.queryByText("memo.txt")).not.toBeInTheDocument();
  expect(screen.getByText("next-chat.png")).toBeVisible();
  expect(composer).toHaveValue("Compare the findings");

  fireEvent.click(within(card).getByRole("button", { name: "Stop" }));
  await waitFor(() => expect(cancel).toHaveBeenCalledWith(running.id));
  expect(await screen.findByText("cancelled")).toBeVisible();
});

it("fetches a completed attachment report only when opened and labels source coverage", async () => {
  const client = new ManaBackendClient();
  vi.spyOn(client, "getApprovals").mockResolvedValue({ pending: [] });
  vi.spyOn(client, "getBackgroundTasks").mockResolvedValue({
    tasks: [{ ...running, status: "done", canCancel: false, reportAvailable: true }],
  });
  const reportText = "<script>Quoted code is report evidence.</script>";
  const fetchReport = vi.spyOn(client, "getAttachmentBatchReport").mockResolvedValue({
    title: running.title,
    text: reportText,
    sources: [{ name: "memo.txt", status: "partial" }, { name: "interview.wav", status: "unreadable" }],
  });
  const { container } = render(<TasksAndProposalsPanel client={client} />);
  const open = await screen.findByRole("button", { name: "Open report" });
  expect(fetchReport).not.toHaveBeenCalled();
  fireEvent.click(open);
  expect(await screen.findByText(reportText)).toBeVisible();
  expect(fetchReport).toHaveBeenCalledWith(running.id);
  expect(screen.getByText(/Partially analyzed/)).toBeVisible();
  expect(screen.getByText(/Could not read or transcribe/)).toBeVisible();
  expect(container.querySelector("script")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Hide report" }));
  expect(screen.getByText(reportText)).not.toBeVisible();
});
