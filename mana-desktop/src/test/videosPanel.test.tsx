import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { VideosPanel } from "../components/VideosPanel";
import type { ManaBackendClient } from "../api/backendClient";

describe("VideosPanel (#315)", () => {
  it("sends the prompt, length and frame shape, then shows the queued job", async () => {
    let jobs: unknown[] = [];
    const client = {
      listVideoJobs: vi.fn(async () => jobs),
      listVideos: vi.fn(async () => []),
      generateVideo: vi.fn(async (req: { prompt: string; seconds: number }) => {
        jobs = [{ id: "j1", status: "queued", prompt: req.prompt, seconds: req.seconds, source: "user" }];
        return jobs[0];
      }),
      cancelVideoJob: vi.fn(),
      getVideoBlob: vi.fn(),
    } as unknown as ManaBackendClient;

    render(<VideosPanel client={client} />);
    expect(await screen.findByText("No clips yet.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Video prompt"), { target: { value: " rain on a window " } });
    fireEvent.change(screen.getByLabelText("Length in seconds"), { target: { value: "8" } });
    fireEvent.click(screen.getByText("9:16"));
    fireEvent.click(screen.getByText("Generate"));

    await waitFor(() =>
      expect(client.generateVideo).toHaveBeenCalledWith({ prompt: "rain on a window", seconds: 8, aspect: "portrait", firstFrameBase64: undefined }),
    );
    expect(await screen.findByText("Waiting for the GPU · 8s")).toBeTruthy();
  });
});
