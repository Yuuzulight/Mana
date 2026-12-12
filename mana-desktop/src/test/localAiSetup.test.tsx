import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ManaBackendClient } from "../api/backendClient";
import { LocalAiSetup } from "../onboarding/LocalAiSetup";
import type { HardwareProfile } from "../types/mana";
import type { SetupReport } from "../types/setup";

const hardware: HardwareProfile = {
  os: "linux", arch: "x86_64", cpuBrand: "CPU", cpuCores: 8,
  ramTotalMb: 8192, ramFreeMb: 4096, gpus: [], recommendedBackend: "cpu",
  availableBackends: ["cpu"], recommendedGpuLayers: 0, recommendedModelTier: "fast", diagnostics: [],
};

const report: SetupReport = {
  backends: {
    llama: { installed: false },
    gguf: { installed: false, path: null },
    whisper: { binInstalled: false, modelInstalled: false },
  },
  detectedModels: [],
  externalBackends: [
    {
      id: "ollama", label: "Ollama", kind: "openai_compatible",
      baseUrl: "http://127.0.0.1:11434/v1", running: true, models: ["qwen3:4b", "qwen3:8b"],
    },
  ],
  offers: [
    {
      target: "whisper-bin", id: "whisper-cpu", label: "Whisper binary",
      tier: "cpu", digestAvailable: true, sizeBytes: 10_000_000,
    },
    {
      target: "gguf", id: "gguf-fast", label: "Qwen model",
      tier: "fast", digestAvailable: true, sizeBytes: 1_500_000_000,
    },
  ],
  activeInstalls: {},
};

function makeClient() {
  return {
    getSetupReport: vi.fn().mockResolvedValue(report),
    installSetupOffer: vi.fn().mockResolvedValue({ gguf: { state: "done", step: "Completed", percent: 100, error: null } }),
    useDetectedSetup: vi.fn().mockResolvedValue(undefined),
  } as unknown as ManaBackendClient;
}

describe("Local AI setup", () => {
  it("offers verified GGUF downloads but keeps the Windows installer manual on Linux", async () => {
    const client = makeClient();
    render(<LocalAiSetup client={client} hardware={hardware} scanRevision={0} />);
    const download = await screen.findByRole("button", { name: "Download and install Qwen model" });
    expect(await screen.findByText("Manual installation on this platform")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Download and install Whisper binary" })).not.toBeInTheDocument();
    fireEvent.click(download);
    expect(client.installSetupOffer).toHaveBeenCalledWith(report.offers[1]);
    expect(await screen.findByText("gguf · Completed")).toBeInTheDocument();
  });

  it("configures the selected model from an available local server", async () => {
    const client = makeClient();
    render(<LocalAiSetup client={client} hardware={hardware} scanRevision={0} />);
    fireEvent.change(await screen.findByLabelText("Ollama model"), { target: { value: "qwen3:8b" } });
    fireEvent.click(screen.getByRole("button", { name: "Use Ollama" }));
    expect(client.useDetectedSetup).toHaveBeenCalledWith({
      kind: "openai_compatible", provider: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1", model: "qwen3:8b",
    });
    expect(await screen.findByRole("status")).toHaveTextContent("Using qwen3:8b on your local server.");
  });
});
