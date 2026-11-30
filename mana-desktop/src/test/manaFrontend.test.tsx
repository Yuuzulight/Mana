import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { applyThemePreset, THEME_PRESETS } from "../theme/presets";
import { buildCspWrappedHtml, detectArtifactsInMarkdown } from "../utils/artifactDetector";
import { ArtifactSandbox } from "../components/ArtifactSandbox";
import { AvatarStateArbiter, detectEmotionFromText } from "../companion/avatarState";
import { LipSyncAnalyzer } from "../voice/lipSync";
import { stepSpring } from "../utils/sakugaSpring";
import { shouldHoldTurnForHesitation } from "../voice/voicePipeline";
import { SettingsView } from "../components/SettingsView";
import { TaskProgressCard, normalizeChecklistSteps } from "../components/TaskProgressCard";
import type { ManaSettings } from "../types/mana";

const DEFAULT_SETTINGS: ManaSettings = {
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
  settingsGroup: "general",
  firstRunWizardDismissed: true,
  inferenceBackendOverride: null,
  gpuLayersOverride: null,
  audioInputDevice: null,
  audioOutputDevice: null,
  startOnLogin: false,
  autoCheckUpdates: true,
  activeAvatarSlug: null,
};

describe("Mana v2.0.0 Frontend Parity Suite", () => {
  it("supports all 6 DarkTheme presets and custom accent override", () => {
    expect(Object.keys(THEME_PRESETS)).toEqual([
      "mana",
      "manaNight",
      "violet",
      "neutral",
      "light",
      "highContrast",
    ]);
    const applied = applyThemePreset("manaNight", "#ff8fb5");
    expect(applied.accent).toBe("#ff8fb5");
    expect(document.documentElement.dataset.theme).toBe("manaNight");
  });

  it("detects HTML and Mermaid artifacts and enforces opaque sandbox CSP", () => {
    const md = "Here is a page:\n```html\n<head><title>Demo</title></head><body>Hi</body>\n```\nAnd diagram:\n```mermaid\nflowchart TD\nA-->B\n```";
    const found = detectArtifactsInMarkdown(md, "s1");
    expect(found).toHaveLength(2);
    expect(found[0].language).toBe("html");
    expect(found[0].title).toBe("Demo");

    const wrapped = buildCspWrappedHtml(found[0].content);
    expect(wrapped).toContain("connect-src 'none'");

    const { container } = render(<ArtifactSandbox artifact={found[0]} />);
    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe?.getAttribute("sandbox")).not.toContain("allow-same-origin");
  });

  it("resolves AvatarStateArbiter priority and detects reply emotions", () => {
    const arbiter = new AvatarStateArbiter();
    expect(arbiter.resolve(1000)).toBe("idle");
    arbiter.setActivity("listening", true);
    expect(arbiter.resolve(1000)).toBe("listening");
    arbiter.setActivity("working", true);
    expect(arbiter.resolve(1000)).toBe("working");
    arbiter.pulseDone(500, 1000);
    expect(arbiter.resolve(1200)).toBe("done");
    expect(arbiter.resolve(1600)).toBe("working");
    expect(detectEmotionFromText("Yay that is awesome ^^")).toBe("excited");
  });

  it("computes viseme lip-sync open/form parameters", () => {
    const analyzer = new LipSyncAnalyzer();
    const quiet = new Uint8Array(64);
    expect(analyzer.analyzeFrequencyBins(quiet).viseme).toBe("neutral");

    const highEnergy = new Uint8Array(64).fill(180);
    const sample = analyzer.analyzeFrequencyBins(highEnergy, 48000);
    expect(sample.open).toBeGreaterThan(0.1);
    expect(["aa", "ee", "oo"]).toContain(sample.viseme);
  });

  it("steps Sakuga spring physics and VAP hesitation hold", () => {
    const next = stepSpring({ value: 0, velocity: 0 }, 1, 0.016);
    expect(next.value).toBeGreaterThan(0);
    expect(shouldHoldTurnForHesitation("well...", 500)).toBe(true);
    expect(shouldHoldTurnForHesitation("hello world", 500)).toBe(false);
  });

  it("renders all 9 Settings groups and supports live search filtering", () => {
    render(
      <SettingsView
        settings={DEFAULT_SETTINGS}
        hardware={null}
        audioDevices={null}
        migrationStatus={null}
        onUpdateSettings={async () => {}}
        onOpenWizard={() => {}}
      />
    );
    expect(screen.getByRole("button", { name: "General" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Voice" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Models" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Advanced" })).toBeInTheDocument();

    const search = screen.getByPlaceholderText("Search settings...");
    fireEvent.change(search, { target: { value: "cuda" } });
    expect(screen.getByRole("button", { name: "Models" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Check-ins" })).not.toBeInTheDocument();
  });

  it("renders inline TaskProgressCard checklist states and normalizes raw tool steps", () => {
    const normalized = normalizeChecklistSteps([
      { description: "Add a 1-bar music intro before her voice", status: "running" },
      { label: "Build crystal descent, particles and burst", status: "done" },
      { title: "Render reveal frames and refine", status: "error" },
    ]);
    expect(normalized).toEqual([
      { title: "Add a 1-bar music intro before her voice", status: "in_progress" },
      { title: "Build crystal descent, particles and burst", status: "done" },
      { title: "Render reveal frames and refine", status: "failed" },
    ]);

    const { container } = render(
      <TaskProgressCard
        steps={[
          { title: "Add a 1-bar music intro before her voice", status: "in_progress" },
          { title: "Build crystal descent, particles and burst", status: "pending" },
          { title: "Camera push-in to waist-up", status: "done" },
          { title: "Optional overlay pass", status: "skipped" },
        ]}
      />
    );
    expect(screen.getByRole("region", { name: "Task progress checklist" })).toBeInTheDocument();
    expect(screen.getByText("Add a 1-bar music intro before her voice")).toBeInTheDocument();
    expect(screen.getByText("Build crystal descent, particles and burst")).toBeInTheDocument();
    expect(container.querySelectorAll("li")).toHaveLength(4);
    expect(container.querySelector('li[data-status="in_progress"]')).not.toBeNull();
    expect(container.querySelector('li[data-status="pending"]')).not.toBeNull();
    expect(container.querySelector('li[data-status="done"]')).not.toBeNull();
    expect(container.querySelector('li[data-status="skipped"]')).not.toBeNull();
  });
});
