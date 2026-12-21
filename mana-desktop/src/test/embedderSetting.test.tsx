import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { SettingsView } from "../components/SettingsView";
import type { ManaBackendClient } from "../api/backendClient";
import type { EmbedderStatus, ManaSettings } from "../types/mana";

const BASE_SETTINGS: ManaSettings = {
  schemaVersion: 2,
  backendBaseUrl: "http://127.0.0.1:5005",
  themePreset: "mana",
  accentHex: null,
  userName: "Yuuzu",
  wakePrefilter: null,
  wakeWordRequired: false,
  echoCancellation: true,
  silenceBufferMs: null,
  vadThreshold: null,
  localOnly: false,
  noCheckIns: false,
  bargeInMode: "minWords",
  voiceprintGate: null,
  speakerThreshold: null,
  activePresetId: null,
  avatarClickThrough: false,
  avatarLeft: null,
  avatarTop: null,
  hotkeys: {},
  chatBubbles: false,
  captions: true,
  dictateAnywhere: false,
  dictateKey: null,
  dictateHoldThresholdMs: null,
  avatarHidesWithChat: true,
  showAvatar: true,
  gamingModeDetection: true,
  holdSpeechDuringAudio: true,
  cameraSnapshots: false,
  keepVoiceClips: false,
  cameraSnapshotFolder: null,
  desktopActionFolders: null,
  addOnsAllowed: [],
  pinnedChats: [],
  seenChats: {},
  chatsSeenSince: null,
  avatarFraming: "waist",
  overlayFraming: "full",
  overlayScale: 1,
  lastSessionId: null,
  lastSessionAuto: false,
  railTool: null,
  railToolPinned: false,
  railToolWidth: null,
  settingsGroup: "models",
  firstRunWizardDismissed: true,
  inferenceBackendOverride: null,
  gpuLayersOverride: null,
  audioInputDevice: null,
  audioOutputDevice: null,
  startOnLogin: false,
  autoCheckUpdates: true,
  activeAvatarSlug: null,
};

function makeClient(initial: EmbedderStatus | null, nextAfterSet?: EmbedderStatus) {
  return {
    getModelStatus: vi.fn().mockResolvedValue({ embedder: initial }),
    setEmbedderDevice: vi.fn().mockResolvedValue({ embedder: nextAfterSet || initial }),
  } as unknown as ManaBackendClient;
}

describe("Memory Embedder CPU/GPU setting (#1483)", () => {
  it("displays live embedder device/footprint and swaps between GPU and CPU cleanly", async () => {
    const client = makeClient(
      {
        device: "gpu",
        savedDevice: null,
        envOverride: null,
        enabled: true,
        model: "Qwen3-Embedding-0.6B-Q8_0.gguf",
        configuredDevice: "gpu",
        running: true,
        activeDevice: "gpu",
        estimate: { ramMb: 610, vramMb: 2355 },
      },
      {
        device: "cpu",
        savedDevice: "cpu",
        envOverride: null,
        enabled: true,
        model: "Qwen3-Embedding-0.6B-Q8_0.gguf",
        configuredDevice: "cpu",
        running: false,
        activeDevice: null,
        estimate: { ramMb: 1122 },
      }
    );

    render(
      <SettingsView
        client={client}
        settings={BASE_SETTINGS}
        hardware={null}
        audioDevices={null}
        migrationStatus={null}
        onUpdateSettings={async () => {}}
        onOpenWizard={() => {}}
      />
    );

    expect(await screen.findByTestId("embedder-live-status")).toHaveTextContent(
      /Running on GPU \(~2\.3 GB VRAM\)/i
    );

    const cpuBtn = screen.getByRole("button", { name: "CPU" });
    fireEvent.click(cpuBtn);

    await waitFor(() => {
      expect(client.setEmbedderDevice).toHaveBeenCalledWith("cpu");
      expect(screen.getByTestId("embedder-live-status")).toHaveTextContent(
        /Idle — next start on CPU \(~1\.1 GB RAM\)/i
      );
    });
  });

  it("locks buttons and shows notice when MANA_EMBEDDER_DEVICE overrides the setting", async () => {
    const client = makeClient({
      device: "cpu",
      savedDevice: "gpu",
      envOverride: "cpu",
      enabled: true,
      model: "Qwen3-Embedding-0.6B-Q8_0.gguf",
      configuredDevice: "cpu",
      running: true,
      activeDevice: "cpu",
      estimate: { ramMb: 1122 },
    });

    render(
      <SettingsView
        client={client}
        settings={BASE_SETTINGS}
        hardware={null}
        audioDevices={null}
        migrationStatus={null}
        onUpdateSettings={async () => {}}
        onOpenWizard={() => {}}
      />
    );

    expect(await screen.findByText(/Overridden by MANA_EMBEDDER_DEVICE=cpu/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "CPU" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "GPU" })).toBeDisabled();
  });
});

it("defaults older settings to free placement and edits only the active model", () => {
  const update = vi.fn(async (_next: ManaSettings) => {});
  render(<SettingsView client={{} as ManaBackendClient}
    settings={{ ...BASE_SETTINGS, settingsGroup: "general", activeAvatarSlug: "a",
      companionOffsets: { a: 5, b: 17 } }}
    hardware={null} audioDevices={null} migrationStatus={null}
    onUpdateSettings={update} onOpenWizard={() => {}} />);
  const select = screen.getByText("Foreground window").parentElement!;
  expect(select).toHaveValue("free");
  fireEvent.change(select, { target: { value: "taskbar" } });
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ companionAnchor: "taskbar" }));
  fireEvent.change(screen.getByDisplayValue("5"), { target: { value: "-15" } });
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ companionOffsets: { a: -15, b: 17 } }));
});

it("commits music preferences without enabling monitoring implicitly", async () => {
  const update = vi.fn().mockResolvedValue(undefined);
  render(
    <SettingsView
      settings={{ ...BASE_SETTINGS, settingsGroup: "general" }}
      client={makeClient(null)}
      hardware={null}
      audioDevices={null}
      migrationStatus={null}
      onUpdateSettings={update}
      onOpenWizard={() => {}}
    />
  );
  const apps = screen.getByLabelText("Allowed apps");
  fireEvent.change(apps, { target: { value: "Spotify.exe, chrome.exe" } });
  fireEvent.blur(apps);
  expect(update.mock.calls[0][0].musicApps).toBe("Spotify.exe, chrome.exe");
  expect(update.mock.calls[0][0].musicEnabled).toBeFalsy();
  const slider = screen.getByLabelText("Peak threshold");
  expect(slider).toHaveValue("15");
  fireEvent.change(slider, { target: { value: "37" } });
  fireEvent.pointerUp(slider);
  await waitFor(() => expect(update.mock.calls[1][0].musicThreshold).toBe(37));
});
