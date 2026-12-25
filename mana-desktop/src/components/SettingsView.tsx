import { flushSync } from "react-dom";
import { canWipe } from "../utils/craft";
import { visibleDuringChat } from "./DesktopHud";
import { ContentPacks } from "./ContentPacks";
import type { GitMode, GitTier, ToolMode } from "../api/backendClient";
import { useEffect, useMemo, useState, useRef } from "react";
import { Search, Undo2, FolderOpen, RefreshCw, Shield, Cpu, Mic, HardDrive } from "lucide-react";
import { THEME_PRESETS } from "../theme/presets";
import type { ManaBackendClient } from "../api/backendClient";
import { McpServersPanel } from "./McpServersPanel";
import { PluginStorePanel } from "./PluginStorePanel";
import type {
  AudioDevicesReport,
  EmbedderStatus,
  HardwareProfile,
  ManaSettings,
  MigrationStatus,
  UpdateCheckReport,
} from "../types/mana";
import {
  checkForUpdates,
  exportPortableBackup,
  installUpdate,
  openUserFolder,
  restartBackend,
  restorePortableBackup,
  runV1Migration,
  setCompanionVisible,
} from "../api/tauriBridge";
import { save as saveDialog, open as openDialog } from "@tauri-apps/plugin-dialog";

type GroupId =
  | "general"
  | "voice"
  | "checkins"
  | "memory"
  | "models"
  | "permissions"
  | "privacy"
  | "connections"
  | "advanced";

const GROUPS: { id: GroupId; label: string; desc: string; keywords: string }[] = [
  { id: "general", label: "General", desc: "Theme, user name, companion visibility, startup & updates", keywords: "theme preset accent mana glass updates startup" },
  { id: "voice", label: "Voice", desc: "Audio devices, wake word, VAD, barge-in, dictate anywhere", keywords: "mic speaker audio wake word vad silero barge-in tts qwen3 kokoro" },
  { id: "checkins", label: "Check-ins", desc: "Proactive messages, gentle check-ins & heartbeat", keywords: "proactive check-ins briefing mood" },
  { id: "memory", label: "Memory", desc: "Hebbian graph, Obsidian vault, Dream Mode & session search", keywords: "memory facts obsidian dream mode sleep" },
  { id: "models", label: "Models", desc: "Hardware backend (CUDA/Metal/ROCm/Vulkan/CPU), GPU layers, embedder & GGUF", keywords: "gguf llama cuda metal rocm vulkan cpu gpu offload embedder embedding vram" },
  { id: "permissions", label: "Permissions", desc: "Tool approvals and Git/GitHub tiers", keywords: "approvals git github folders desktop" },
  { id: "privacy", label: "Privacy", desc: "Local-only policy, camera snapshots & voice clip retention", keywords: "local-only privacy camera voice clips telemetry" },
  { id: "connections", label: "Connections", desc: "Plugins, MCP, skills, presets, mobile PWA, Telegram & Discord", keywords: "plugins mcp skills presets telegram discord obsidian ffxiv" },
  { id: "advanced", label: "Advanced", desc: "Backend URL, v1.0.0 migration, portable backup & restart", keywords: "backend url migration backup restore restart logs" },
];

interface SettingsViewProps {
  client?: ManaBackendClient;
  settings: ManaSettings;
  hardware: HardwareProfile | null;
  audioDevices: AudioDevicesReport | null;
  migrationStatus: MigrationStatus | null;
  onUpdateSettings: (next: ManaSettings) => Promise<void>;
  onOpenWizard: () => void;
  // Bumped by the tray's "Check for Updates" and the startup check: opens
  // General and runs a check.
  checkUpdatesNonce?: number;
}

export function SettingsView({
  client,
  settings,
  hardware,
  audioDevices,
  migrationStatus,
  onUpdateSettings,
  onOpenWizard,
  checkUpdatesNonce = 0,
}: SettingsViewProps) {
  const [activeGroup, setActiveGroup] = useState<GroupId>(
    (GROUPS.some((g) => g.id === settings.settingsGroup) ? settings.settingsGroup : "general") as GroupId
  );
  const [peakDraft, setPeakDraft] = useState<number | null>(null);
  const [search, setSearch] = useState("");
  const [undoStack, setUndoStack] = useState<ManaSettings[]>([]);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [updateReport, setUpdateReport] = useState<UpdateCheckReport | null>(null);
  const [updateBusy, setUpdateBusy] = useState<string | null>(null);

  const runUpdateCheck = async () => {
    setUpdateBusy("Checking...");
    try {
      setUpdateReport(await checkForUpdates());
    } finally {
      setUpdateBusy(null);
    }
  };

  const runUpdateInstall = async () => {
    setUpdateBusy("Downloading...");
    try {
      await installUpdate((f) => setUpdateBusy(`Downloading ${Math.round(f * 100)}%`));
    } catch (e) {
      setUpdateReport((r) => r && { ...r, updateAvailable: false, error: String(e) });
      setUpdateBusy(null);
    }
  };

  useEffect(() => {
    if (checkUpdatesNonce === 0) return;
    setActiveGroup("general");
    void runUpdateCheck();
  }, [checkUpdatesNonce]);
  const [embedderStatus, setEmbedderStatus] = useState<EmbedderStatus | null>(null);
  const [embedderBusy, setEmbedderBusy] = useState(false);
  const [embedderError, setEmbedderError] = useState<string | null>(null);

  useEffect(() => {
    if (!client || activeGroup !== "models") return;
    let active = true;
    void client
      .getModelStatus()
      .then((res) => {
        if (active && res?.embedder) {
          setEmbedderStatus(res.embedder);
          setEmbedderError(null);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [client, activeGroup]);

  const handleSelectEmbedderDevice = async (device: "cpu" | "gpu") => {
    if (!client) return;
    setEmbedderBusy(true);
    setEmbedderError(null);
    try {
      const res = await client.setEmbedderDevice(device);
      if (res?.embedder) setEmbedderStatus(res.embedder);
    } catch (e) {
      setEmbedderError(e instanceof Error ? e.message : String(e));
    } finally {
      setEmbedderBusy(false);
    }
  };

  const modelKey = settings.activeAvatarSlug ?? "";
  const commit = async (patch: Partial<ManaSettings>) => {
    setUndoStack((prev) => [...prev.slice(-19), settings]);
    await onUpdateSettings({ ...settings, ...patch });
  };

  function changeTheme(themePreset: string, anchor: HTMLElement) {
    const update = () => { void commit({ themePreset }); };
    if (!canWipe(typeof document.startViewTransition === "function")) return update();
    const rect = anchor.getBoundingClientRect();
    const root = document.documentElement;
    root.style.setProperty("--wipe-x", rect.left + rect.width / 2 + "px");
    root.style.setProperty("--wipe-y", rect.top + rect.height / 2 + "px");
    try {
      const transition = document.startViewTransition(() => flushSync(update));
      void transition.ready.catch(() => {}); // A skipped transition still runs update.
    } catch {
      update();
    }
  }

  const savePeak = () => {
    if (peakDraft === null) return;
    void commit({ musicThreshold: peakDraft }).finally(() => setPeakDraft(null));
  };

  const handleUndo = async () => {
    const prev = undoStack[undoStack.length - 1];
    if (!prev) return;
    setUndoStack((s) => s.slice(0, -1));
    await onUpdateSettings(prev);
  };

  const filteredGroups = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return GROUPS;
    return GROUPS.filter(
      (g) =>
        g.label.toLowerCase().includes(q) ||
        g.desc.toLowerCase().includes(q) ||
        g.keywords.toLowerCase().includes(q)
    );
  }, [search]);

  const currentMeta = GROUPS.find((g) => g.id === activeGroup) ?? GROUPS[0];

  return (
    <div className="flex h-full text-xs bg-[var(--mana-bg)] text-[var(--mana-text)]">
      {/* Sidebar */}
      <div className="w-52 border-r border-[var(--mana-border)] bg-[var(--mana-panel)] flex flex-col p-2.5 space-y-2">
        <div className="relative">
          <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-[var(--mana-muted)]" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search settings..."
            className="w-full pl-8 pr-2 py-1.5 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)] text-[var(--mana-text)]"
          />
        </div>
        <div className="flex-1 space-y-0.5 overflow-y-auto">
          {filteredGroups.map((g) => (
            <button
              key={g.id}
              type="button"
              onClick={() => setActiveGroup(g.id)}
              className={`w-full text-left px-2.5 py-2 rounded-lg transition-colors ${
                activeGroup === g.id
                  ? "bg-[var(--mana-accent)] text-white font-semibold"
                  : "hover:bg-[var(--mana-panel2)] text-[var(--mana-text)]"
              }`}
            >
              {g.label}
            </button>
          ))}
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 flex flex-col min-w-0">
        <div className="px-5 py-3 border-b border-[var(--mana-border)] flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold">{currentMeta.label}</h2>
            <p className="text-[11px] text-[var(--mana-muted)]">{currentMeta.desc}</p>
          </div>
          {undoStack.length > 0 && (
            <button
              type="button"
              onClick={() => void handleUndo()}
              className="flex items-center gap-1 px-2.5 py-1 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] hover:border-[var(--mana-accent)]"
            >
              <Undo2 className="w-3.5 h-3.5" /> Undo
            </button>
          )}
        </div>

        {statusNote && (
          <div className="mx-5 mt-3 p-2 rounded bg-[var(--mana-panel2)] border border-[var(--mana-accent)]/40 text-[11px]">
            {statusNote}
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {activeGroup === "general" && (
            <>
              <Row label="Your name" desc="Used in Mana's welcome greeting">
                <input
                  type="text"
                  value={settings.userName ?? ""}
                  onChange={(e) => void commit({ userName: e.target.value || null })}
                  placeholder="Optional display name"
                  className="px-2.5 py-1.5 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] w-52"
                />
              </Row>
              <Row label="Theme preset" desc="Ported from v1.0.0 DarkTheme presets">
                <select
                  value={settings.themePreset}
                  onChange={e => changeTheme(e.currentTarget.value, e.currentTarget)}
                  className="px-2.5 py-1.5 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] w-52"
                >
                  {Object.values(THEME_PRESETS).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
                <button type="button" aria-pressed={settings.themePreset === "manaNight"}
                  className="ml-2 rounded px-2 py-1.5 bg-[var(--mana-panel)] border border-[var(--mana-border)]"
                  onClick={e => changeTheme(settings.themePreset === "manaNight" ? "mana" : "manaNight", e.currentTarget)}>
                  Mana Night
                </button>
              </Row>
              {([
                ["showAvatar", "Show Pet", "Display Mana in the floating companion."],
                ["showHudRings", "Show HUD Rings", "Add context and GPU memory rings to the desktop."],
                ["ringsOnly", "Rings-Only", "Hide the pet and keep the rings. Your other choices are preserved."],
              ] as const).map(([key, label, desc]) => (
                <Row key={key} label={label} desc={desc}>
                  <Toggle checked={!!settings[key]} onChange={async value => {
                    const patch = { [key]: value };
                    await commit(patch);
                    await setCompanionVisible(visibleDuringChat({ ...settings, ...patch }));
                  }} />
                </Row>
              ))}
              <Row label="Music sway (Windows)" desc="Read peak levels from listed playback apps only. No audio is recorded.">
                <Toggle checked={settings.musicEnabled ?? false} onChange={(musicEnabled) => void commit({ musicEnabled })} />
              </Row>
              <Row label="Allowed apps" desc="Comma-separated executable names. Leave blank to monitor nothing. FFXIV and Discord are excluded.">
                <input aria-label="Allowed apps" className="bg-transparent border rounded px-2"
                  key={settings.musicApps} defaultValue={settings.musicApps ?? ""} placeholder="Spotify.exe, chrome.exe"
                  onBlur={(e) => {
                    if (e.target.value !== (settings.musicApps ?? "")) void commit({ musicApps: e.target.value });
                  }} />
              </Row>
              <Row label="Peak threshold" desc="Minimum playback peak as a percentage">
                <input aria-label="Peak threshold" type="range" min="1" max="100"
                  value={peakDraft ?? settings.musicThreshold ?? 15}
                  onChange={(e) => setPeakDraft(Number(e.target.value))}
                  onPointerUp={savePeak}
                  onKeyUp={savePeak}
                  onBlur={savePeak} />
                <output>{peakDraft ?? settings.musicThreshold ?? 15}%</output>
              </Row>
              <Row label="Companion hides while chat is open" desc="Steps aside automatically when main window is active">
                <Toggle
                  checked={settings.avatarHidesWithChat}
                  onChange={async v => {
                    await commit({ avatarHidesWithChat: v });
                    await setCompanionVisible(visibleDuringChat({ ...settings, avatarHidesWithChat: v }));
                  }}
                />
              </Row>
              <Row label="Companion click-through" desc="Let mouse clicks pass through the avatar window">
                <Toggle
                  checked={settings.avatarClickThrough}
                  onChange={(v) => void commit({ avatarClickThrough: v })}
                />
              </Row>
              <Row label="Automatic click-through" desc="Windows only. Shrinks the avatar to 66% of its normal size and passes clicks through the margins when full click-through is off.">
                <Toggle checked={!!settings.companionAutoPass} onChange={(v) => void commit({ companionAutoPass: v })} />
              </Row>
              <Row label="Sit on" desc="Windows only. Keep the current position when there is no room above the target.">
                <select value={settings.companionAnchor ?? "free"} onChange={(e) => void commit({ companionAnchor: e.target.value })}>
                  <option value="free">Free</option>
                  <option value="window">Foreground window</option>
                  <option value="taskbar">Primary taskbar</option>
                </select>
              </Row>
              <Row label="Sitting offset (px)" desc={modelKey || "Default avatar"}>
                <input type="number" min={-300} max={300} className="w-20"
                  value={settings.companionOffsets?.[modelKey] ?? 0}
                  onChange={(e) => void commit({ companionOffsets: { ...settings.companionOffsets,
                    [modelKey]: Math.max(-300, Math.min(300, Math.trunc(Number(e.target.value)))) } })} />
              </Row>
              <ContentPacks />
              <Row label="First-run Setup Wizard" desc="Re-open guided hardware, model & Live2D setup">
                <button
                  type="button"
                  onClick={onOpenWizard}
                  className="px-3 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] hover:border-[var(--mana-accent)]"
                >
                  Open Setup Wizard
                </button>
              </Row>
              <Row label="Application Updates" desc="Check signed Tauri updater feed">
                <div className="flex items-center gap-2">
                  {updateReport?.updateAvailable ? (
                    <button
                      type="button"
                      disabled={updateBusy !== null}
                      onClick={() => void runUpdateInstall()}
                      className="px-3 py-1.5 rounded bg-[var(--mana-accent)] text-white disabled:opacity-60"
                    >
                      Install {updateReport.version} and restart
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={updateBusy !== null}
                      onClick={() => void runUpdateCheck()}
                      className="px-3 py-1.5 rounded bg-[var(--mana-accent)] text-white disabled:opacity-60"
                    >
                      Check for Updates
                    </button>
                  )}
                  {(updateBusy || updateReport) && (
                    <span
                      className="text-[11px] text-[var(--mana-muted)]"
                      title={updateReport?.updateAvailable ? updateReport.notes ?? undefined : undefined}
                    >
                      {updateBusy ??
                        (updateReport!.updateAvailable
                          ? `Version ${updateReport!.version} is ready`
                          : updateReport!.error || "Up to date")}
                    </span>
                  )}
                </div>
              </Row>
            </>
          )}

          {activeGroup === "voice" && (
            <>
              <Row label="Microphone input" desc={`Audio host: ${audioDevices?.hostName ?? "default"}`}>
                <select
                  value={settings.audioInputDevice ?? ""}
                  onChange={(e) => void commit({ audioInputDevice: e.target.value || null })}
                  className="px-2.5 py-1.5 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] w-60"
                >
                  <option value="">System default ({audioDevices?.defaultInput ?? "Auto"})</option>
                  {(audioDevices?.inputs ?? []).map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </Row>
              <Row label="Audio output" desc="TTS & voice response playback device">
                <select
                  value={settings.audioOutputDevice ?? ""}
                  onChange={(e) => void commit({ audioOutputDevice: e.target.value || null })}
                  className="px-2.5 py-1.5 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] w-60"
                >
                  <option value="">System default ({audioDevices?.defaultOutput ?? "Auto"})</option>
                  {(audioDevices?.outputs ?? []).map((d) => (
                    <option key={d} value={d}>{d}</option>
                  ))}
                </select>
              </Row>
              <Row label="Require wake word" desc="Wait for 'Mana' / 'wake up' before responding">
                <Toggle checked={settings.wakeWordRequired} onChange={(v) => void commit({ wakeWordRequired: v })} />
              </Row>
              <Row label="Echo cancellation" desc="Suppress Mana's own voice from triggering mic">
                <Toggle checked={settings.echoCancellation} onChange={(v) => void commit({ echoCancellation: v })} />
              </Row>
              <Row label="Barge-in mode" desc="How talking over Mana interrupts playback">
                <select
                  value={settings.bargeInMode}
                  onChange={(e) => void commit({ bargeInMode: e.target.value })}
                  className="px-2.5 py-1.5 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] w-52"
                >
                  <option value="minWords">Smart (min words + SenseVoice)</option>
                  <option value="always">Always interrupt</option>
                  <option value="notWhileSpeaking">Hold while speaking</option>
                </select>
              </Row>
              <Row label="Hold speech during media/calls" desc="Pause spoken remarks when another app plays audio">
                <Toggle checked={settings.holdSpeechDuringAudio} onChange={(v) => void commit({ holdSpeechDuringAudio: v })} />
              </Row>
              <Row label="Captions overlay" desc="Show spoken subtitles near the companion">
                <Toggle checked={settings.captions ?? !settings.chatBubbles} onChange={(v) => void commit({ captions: v })} />
              </Row>
            </>
          )}

          {activeGroup === "checkins" && (
            <>
              <Row label="Disable gentle check-ins" desc="Passes MANA_LAUNCHER_CHECK_INS=0 on next start">
                <Toggle checked={settings.noCheckIns} onChange={(v) => void commit({ noCheckIns: v })} />
              </Row>
              <Row label="Additional games" desc="Comma-separated executable names, including .exe">
                <input key={settings.gameProcesses?.join(", ")} defaultValue={settings.gameProcesses?.join(", ")}
                  onBlur={(e) => void commit({ gameProcesses: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) })} />
              </Row>
              <Row label="Gaming mode detection" desc="Windows only. Limit animation to 30 FPS for fullscreen apps, FFXIV and listed games.">
                <Toggle checked={settings.gamingModeDetection} onChange={(v) => void commit({ gamingModeDetection: v })} />
              </Row>
            </>
          )}

          {activeGroup === "memory" && (
            <div className="p-3 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)]">
              <div className="font-medium">Memory &amp; Dream Mode Controls</div>
              <p className="text-[11px] text-[var(--mana-muted)] mt-1">
                SQLite FTS5 + sqlite-vec vector search, Hebbian associative graph, and SLEEP nightly consolidation
                are managed in the Memory rail panel and preserved inside your local user data directory.
              </p>
            </div>
          )}

          {activeGroup === "models" && (
            <>
              <div className="p-3 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)] flex items-center gap-3">
                <Cpu className="w-5 h-5 text-[var(--mana-accent)] shrink-0" />
                <div>
                  <div className="font-medium">
                    Detected Hardware: {hardware ? `${hardware.os}/${hardware.arch} · ${hardware.recommendedBackend.toUpperCase()}` : "Detecting..."}
                  </div>
                  <div className="text-[11px] text-[var(--mana-muted)]">
                    Recommended tier: {hardware?.recommendedModelTier ?? "—"} · Recommended -ngl: {hardware?.recommendedGpuLayers ?? 0}
                  </div>
                </div>
              </div>
              <Row label="Inference backend" desc="Select hardware acceleration or universal CPU fallback">
                <select
                  value={settings.inferenceBackendOverride ?? ""}
                  onChange={(e) => void commit({ inferenceBackendOverride: e.target.value || null })}
                  className="px-2.5 py-1.5 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] w-52"
                >
                  <option value="">Auto ({hardware?.recommendedBackend ?? "auto"})</option>
                  <option value="cuda">NVIDIA CUDA</option>
                  <option value="metal">Apple Metal</option>
                  <option value="rocm">AMD ROCm / HIP</option>
                  <option value="vulkan">Vulkan (AMD/Intel/NVIDIA)</option>
                  <option value="cpu">CPU Only</option>
                </select>
              </Row>
              <Row label="Models folder" desc="Open local GGUF storage directory">
                <button
                  type="button"
                  onClick={() => void openUserFolder("models")}
                  className="flex items-center gap-1 px-3 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
                >
                  <FolderOpen className="w-3.5 h-3.5" /> Open Models Folder
                </button>
              </Row>

              {client && (
                <div className="p-3 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)] space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <div className="font-medium text-[var(--mana-text)]">Memory Embedder</div>
                      <div className="text-[11px] text-[var(--mana-muted)]" data-testid="embedder-live-status">
                        {(() => {
                          if (!embedderStatus) return "Checking embedder status...";
                          if (!embedderStatus.enabled) return "Off — no embedding GGUF model configured";
                          const dev = (embedderStatus.activeDevice || embedderStatus.device).toUpperCase();
                          const est = embedderStatus.estimate;
                          const footprint = est?.vramMb
                            ? `~${(est.vramMb / 1024).toFixed(1)} GB VRAM`
                            : est?.ramMb
                              ? `~${(est.ramMb / 1024).toFixed(1)} GB RAM`
                              : dev === "CPU"
                                ? "~1.1 GB RAM"
                                : "~2.3 GB VRAM";
                          return embedderStatus.running
                            ? `Running on ${dev} (${footprint})`
                            : `Idle — next start on ${dev} (${footprint})`;
                        })()}
                      </div>
                    </div>
                    <div className="inline-flex rounded-lg border border-[var(--mana-border)] bg-[var(--mana-panel)] p-0.5">
                      {(["cpu", "gpu"] as const).map((opt) => {
                        const active = embedderStatus?.device === opt;
                        const locked = Boolean(embedderStatus?.envOverride);
                        return (
                          <button
                            key={opt}
                            type="button"
                            disabled={embedderBusy || locked}
                            aria-pressed={active}
                            onClick={() => void handleSelectEmbedderDevice(opt)}
                            className={`px-3 py-1 rounded text-[11px] font-medium uppercase transition-colors ${
                              active
                                ? "bg-[var(--mana-accent)] text-white"
                                : "text-[var(--mana-muted)] hover:text-[var(--mana-text)]"
                            } disabled:opacity-50`}
                          >
                            {opt.toUpperCase()}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  {embedderStatus?.envOverride && (
                    <div className="text-[11px] text-amber-400">
                      Overridden by MANA_EMBEDDER_DEVICE={embedderStatus.envOverride} in node-bot/.env
                    </div>
                  )}
                  {embedderError && (
                    <div className="text-[11px] text-red-400" role="alert">
                      {embedderError}
                    </div>
                  )}
                  <p className="text-[11px] text-[var(--mana-muted)] leading-relaxed">
                    Takes effect on next use without restarting Mana (stops any active embedder process immediately).
                    Single-turn recall is ~30 ms on CPU vs ~17–39 ms on GPU (~1.1 GB RAM vs ~2.3 GB VRAM); GPU is
                    mainly worth it for bulk re-embedding (256 memories: ~2.5 s on GPU vs ~63.8 s on CPU) when spare
                    VRAM is available.
                  </p>
                </div>
              )}
            </>
          )}

          {activeGroup === "permissions" && (client
            ? <ApprovalSettings client={client} />
            : <p>Connect to the local backend to edit approvals.</p>)}
          {activeGroup === "permissions" && (
            <div className="p-3 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)] space-y-2">
              <div className="flex items-center gap-1.5 font-medium">
                <Shield className="w-4 h-4 text-[var(--mana-accent)]" />
                <span>Least-Privilege Security Boundaries</span>
              </div>
              <p className="text-[11px] text-[var(--mana-muted)]">
                Tauri capabilities enforce strict separation: Folio artifacts execute inside opaque-origin sandboxed
                iframes with zero IPC access, and backend admin routes require the per-run 256-bit launcher key.
              </p>
            </div>
          )}

          {activeGroup === "privacy" && (
            <>
              <Row label="Strict Local-Only mode" desc="Blocks all remote AI providers and external tunnels">
                <Toggle checked={settings.localOnly} onChange={(v) => void commit({ localOnly: v })} />
              </Row>
              <Row label="Camera snapshots" desc="Allow optional local vision snapshots when requested">
                <Toggle checked={settings.cameraSnapshots} onChange={(v) => void commit({ cameraSnapshots: v })} />
              </Row>
              <Row label="Keep voice clips for training" desc="Opt-in local voice dataset recording">
                <Toggle checked={settings.keepVoiceClips} onChange={(v) => void commit({ keepVoiceClips: v })} />
              </Row>
            </>
          )}

          {activeGroup === "connections" && (
            client ? (
              <div className="space-y-4">
                <PluginStorePanel client={client} />
                <McpServersPanel client={client} />
              </div>
            ) : (
              <div className="p-3 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-border)] space-y-1.5">
                <div className="flex items-center gap-1.5 font-medium">
                  <Mic className="w-4 h-4 text-[var(--mana-accent)]" />
                  <span>Plugins, MCP &amp; External Bridges</span>
                </div>
                <p className="text-[11px] text-[var(--mana-muted)]">
                  All 21 plugins (Arcana browser automation, Obsidian vault, Telegram, Discord, Neuro-Bridge, FFXIV)
                  run through the local Node backend with per-platform graceful degradation.
                </p>
              </div>
            )
          )}

          {activeGroup === "advanced" && (
            <>
              <Row label="Local Backend URL" desc="Default: http://127.0.0.1:5005">
                <input
                  type="text"
                  value={settings.backendBaseUrl}
                  onChange={(e) => void commit({ backendBaseUrl: e.target.value })}
                  className="px-2.5 py-1.5 rounded bg-[var(--mana-panel)] border border-[var(--mana-border)] w-60 font-mono"
                />
              </Row>
              <Row label="Restart local backend" desc="Restart managed node-bot service">
                <button
                  type="button"
                  onClick={async () => {
                    setStatusNote("Restarting local backend...");
                    await restartBackend();
                    setStatusNote("Backend restart triggered.");
                  }}
                  className="flex items-center gap-1 px-3 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
                >
                  <RefreshCw className="w-3.5 h-3.5" /> Restart Backend
                </button>
              </Row>
              <Row
                label="v1.0.0 Data Migration"
                desc={
                  migrationStatus?.v1Detected
                    ? migrationStatus.v2Migrated
                      ? `Migrated (${migrationStatus.migratedAt ?? "verified"}) — v1 data preserved`
                      : "v1.0.0 installation data detected — ready to migrate safely"
                    : "No legacy v1.0.0 settings file detected"
                }
              >
                <button
                  type="button"
                  onClick={async () => {
                    const res = await runV1Migration();
                    setStatusNote(res.success ? `Migration complete. Backup: ${res.backupPath}` : `Migration error: ${res.error}`);
                  }}
                  className="flex items-center gap-1 px-3 py-1.5 rounded bg-[var(--mana-accent)] text-white"
                >
                  <HardDrive className="w-3.5 h-3.5" /> Migrate v1.0.0 Data
                </button>
              </Row>
              <Row label="Portable Backup & Restore" desc="Move settings, memories, and avatars across Windows/macOS/Linux">
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      const path = await saveDialog({ defaultPath: "mana-backup.zip", filters: [{ name: "ZIP", extensions: ["zip"] }] });
                      if (typeof path === "string") {
                        const n = await exportPortableBackup(path);
                        setStatusNote(`Exported ${n} files to ${path}`);
                      }
                    }}
                    className="px-2.5 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
                  >
                    Export Backup...
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      const path = await openDialog({ filters: [{ name: "ZIP", extensions: ["zip"] }] });
                      if (typeof path === "string") {
                        const n = await restorePortableBackup(path);
                        setStatusNote(`Restored ${n} files from backup.`);
                      }
                    }}
                    className="px-2.5 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
                  >
                    Restore Backup...
                  </button>
                </div>
              </Row>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function Row({ label, desc, children }: { label: string; desc: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-2.5 border-b border-[var(--mana-border)]">
      <div className="min-w-0">
        <div className="font-medium text-[var(--mana-text)]">{label}</div>
        <div className="text-[11px] text-[var(--mana-muted)]">{desc}</div>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function Toggle({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={`w-10 h-5 rounded-full transition-colors p-0.5 ${
        checked ? "bg-[var(--mana-accent)]" : "bg-[var(--mana-border)]"
      }`}
    >
      <span
        className={`block w-4 h-4 rounded-full bg-white transition-transform ${
          checked ? "translate-x-5" : "translate-x-0"
        }`}
      />
    </button>
  );
}

const approvalRisks = {
  tools: "Tools may change files, run commands or send data without asking. Destructive commands still require approval.",
  local: "Mana may change local files and Git history without asking.",
  github: "Mana may publish changes to GitHub without asking.",
  danger: "Mana may merge pull requests, push to main, force-push or delete branches without asking. Work may be lost.",
};

export function ApprovalSettings({ client }: { client: ManaBackendClient }) {
  const [tools, setTools] = useState<ToolMode>();
  const [git, setGit] = useState<Record<GitTier, GitMode>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<keyof typeof approvalRisks>("tools");
  const dialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    let active = true;
    setTools(undefined);
    setGit(undefined);
    setError("");
    void Promise.all([client.toolApproval(), client.gitApprovals()]).then(([tool, tiers]) => {
      if (active) {
        setTools(tool.mode);
        setGit(tiers.modes);
      }
    }).catch(e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [client]);

  async function save(tier: keyof typeof approvalRisks, mode: ToolMode | GitMode) {
    setBusy(true);
    setError("");
    try {
      if (tier === "tools") setTools((await client.toolApproval(mode as ToolMode)).mode);
      else setGit((await client.gitApprovals({ tier, mode: mode as GitMode })).modes);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset disabled={busy} className="space-y-3">
      <legend>Tool and Git approvals</legend>
      {error && <p role="alert">{error}</p>}
      {tools && git && (["tools", "local", "github", "danger"] as const).map(tier => (
        <label key={tier} className="flex justify-between">
          {{ tools: "Tool approval", local: "Git local", github: "GitHub", danger: "Git danger" }[tier]}
          <select className="bg-[var(--mana-panel2)]" value={tier === "tools" ? tools : git[tier]}
            onChange={event => {
              const mode = event.target.value as ToolMode | GitMode;
              if (mode !== "off") return void save(tier, mode);
              setPending(tier);
              dialog.current?.showModal();
            }}>
            {tier === "tools" && <option value="smart">Smart</option>}
            <option value="ask">Ask every time</option>
            {tier !== "tools" && <option value="once">Ask per repository until always allowed</option>}
            <option value="off">Off</option>
          </select>
        </label>
      ))}
      <dialog ref={dialog} aria-label="Turn approval off?" className="m-auto max-w-sm rounded-lg bg-[var(--mana-panel2)] p-5 text-[var(--mana-text)] backdrop:bg-black/60">
        <p>{approvalRisks[pending]}</p>
        <form method="dialog" className="mt-4 flex justify-between">
          <button>Cancel</button>
          <button type="button" onClick={() => {
            dialog.current?.close();
            void save(pending, "off");
          }}>Accept risk and turn off</button>
        </form>
      </dialog>
    </fieldset>
  );
}
