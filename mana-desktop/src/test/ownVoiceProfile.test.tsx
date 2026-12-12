import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ManaBackendClient } from "../api/backendClient";
import { OwnVoiceProfile } from "../components/OwnVoiceProfile";

const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  open.mockReset();
});

it("shows the chosen recording, requires explicit approval, then can clear the local profile", async () => {
  const client = new ManaBackendClient();
  const file = "D:\\voice\\only-me.wav";
  open.mockResolvedValue(file);
  vi.spyOn(client, "getOwnVoiceProfile").mockResolvedValue({ enrolled: false });
  const enroll = vi.spyOn(client, "enrollOwnVoice")
    .mockResolvedValueOnce({ status: "pending", requestIds: ["approval-id"] })
    .mockResolvedValueOnce({ status: "enrolled" });
  const approve = vi.spyOn(client, "decideApproval").mockResolvedValue();
  const clear = vi.spyOn(client, "clearOwnVoiceProfile").mockResolvedValue({ enrolled: false });
  render(<OwnVoiceProfile client={client} />);

  fireEvent.click(screen.getByRole("button", { name: "Choose voice recording" }));
  expect(await screen.findByText("only-me.wav")).toBeVisible();
  expect(enroll).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Enroll my voice" }));
  const confirm = await screen.findByRole("button", { name: "Approve sample and enroll my voice" });
  expect(enroll).toHaveBeenCalledWith(file);
  expect(approve).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await waitFor(() => expect(approve).toHaveBeenCalledWith("approval-id", true));
  expect(await screen.findByText("Voice profile saved")).toBeVisible();
  expect(enroll).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Clear voice profile" }));
  expect(await screen.findByText("Your local voice profile was cleared.")).toBeVisible();
  expect(clear).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "Clear voice profile" })).not.toBeInTheDocument();
});
