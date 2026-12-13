import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManaBackendClient, type SetupOffer, type SetupReport } from "../api/backendClient";
import { BackendProvisioning } from "../onboarding/BackendProvisioning";

const defaultModel: SetupOffer = {
  target: "gguf", id: "gguf-default", tier: "default", label: "Qwen3 4B", digestAvailable: true,
};
const qualityModel: SetupOffer = {
  ...defaultModel, id: "gguf-quality", tier: "quality", label: "Qwen3 8B",
};

function report(): SetupReport {
  return {
    hardware: { contextTokens: 8192 },
    backends: {
      llama: { installed: true },
      gguf: { installed: false, offer: defaultModel, qualityOffer: qualityModel },
      whisper: { installed: true, binInstalled: true },
    },
    activeInstalls: {},
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("Apple Silicon setup", () => {
  it("sends the selected model through the authenticated background setup API", async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/install")) {
        return Response.json({ progress: { gguf: { state: "running", step: "Downloading", percent: 25 } } });
      }
      if (url.endsWith("/speech")) return Response.json({ language: "en" });
      return Response.json(report());
    });
    vi.stubGlobal("fetch", fetch);
    render(<BackendProvisioning client={new ManaBackendClient("http://127.0.0.1:5005", "key")} />);
    expect(await screen.findByText(/8,192-token/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Install Qwen3 4B" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Install Qwen3 8B" }));
    expect(await screen.findByRole("progressbar", { name: "gguf installation" })).toHaveProperty("value", 25);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:5005/setup/backends/install", expect.objectContaining({
      method: "POST",
      headers: { "Content-Type": "application/json", "x-admin-token": "key" },
      body: JSON.stringify({ target: "gguf", tier: "quality", modelId: "gguf-quality", background: true }),
    }));
  });

  it("sets Mandarin through the existing speech settings API", async () => {
    const fetch = vi.fn(async (url: string, init?: RequestInit) =>
      Response.json(url.endsWith("/speech") ? { language: init?.method === "POST" ? "zh" : "en" } : report()));
    vi.stubGlobal("fetch", fetch);
    render(<BackendProvisioning client={new ManaBackendClient("http://127.0.0.1:5005", "key")} />);
    const select = await screen.findByLabelText("Whisper language");
    fireEvent.change(select, { target: { value: "zh" } });
    await waitFor(() => expect(select).toHaveProperty("value", "zh"));
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:5005/speech", expect.objectContaining({
      method: "POST", body: JSON.stringify({ language: "zh" }),
    }));
  });
});
