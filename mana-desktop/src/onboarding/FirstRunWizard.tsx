import { useEffect, useState } from "react";
import { Cpu, Sparkles, Upload, CheckCircle2, AlertTriangle, FolderOpen, HardDrive } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  getHardwareProfile,
  getLive2DStatus,
  getMigrationStatus,
  getSylphiraFormats,
  openUserFolder,
  runV1Migration,
  scanLocalGgufs,
  validateGgufModel,
  importAvatarZip,
  importVrmAvatar,
  importCubismCore,
} from "../api/tauriBridge";
import type { ManaBackendClient } from "../api/backendClient";
import type {
  DiscoveredGguf,
  HardwareProfile,
  Live2DStatus,
  ManaSettings,
  MigrationStatus,
} from "../types/mana";
import { LocalAiSetup } from "./LocalAiSetup";
import { AvatarGalleryCard } from "../components/AvatarGalleryCard";

interface FirstRunWizardProps {
  client: ManaBackendClient;
  settings: ManaSettings;
  backendStarting: boolean;
  onUpdateSettings: (next: ManaSettings) => Promise<void>;
  onClose: () => void;
}

export function FirstRunWizard({
  client,
  settings,
  backendStarting,
  onUpdateSettings,
  onClose,
}: FirstRunWizardProps) {
  const [hw, setHw] = useState<HardwareProfile | null>(null);
  const [ggufs, setGgufs] = useState<DiscoveredGguf[]>([]);
  const [live2d, setLive2d] = useState<Live2DStatus | null>(null);
  const [migration, setMigration] = useState<MigrationStatus | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [importingAvatar, setImportingAvatar] = useState(false);
  const [voiceReady, setVoiceReady] = useState<string>("Checking...");
  const [localScanRevision, setLocalScanRevision] = useState(0);

  const refresh = async () => {
    const [h, g, l, m, health] = await Promise.allSettled([
      getHardwareProfile(),
      scanLocalGgufs(),
      getLive2DStatus(),
      getMigrationStatus(),
      backendStarting ? Promise.resolve(null) : client.getHealth(),
    ]);
    if (h.status === "fulfilled") setHw(h.value);
    if (g.status === "fulfilled") setGgufs(g.value);
    if (l.status === "fulfilled") setLive2d(l.value);
    if (m.status === "fulfilled") setMigration(m.value);
    if (health.status === "fulfilled" && health.value) {
      setVoiceReady(`TTS: ${health.value.ttsProvider ?? "qwen3tts / kokoro"} · Backend ready`);
    } else if (!backendStarting) {
      setVoiceReady("Local backend unavailable");
    }
  };

  useEffect(() => {
    void refresh();
  }, [backendStarting]);

  const handleChooseGguf = async () => {
    const picked = await openDialog({ filters: [{ name: "GGUF Model", extensions: ["gguf"] }] });
    if (typeof picked !== "string") return;
    try {
      const compat = await validateGgufModel(picked);
      await client.useDetectedSetup({ kind: "gguf", path: picked });
      setLocalScanRevision((revision) => revision + 1);
      setFeedback(
        compat.warning
          ? `Model configured (${compat.fileSizeMb} MB). Note: ${compat.warning}`
          : `Model configured (${compat.fileSizeMb} MB, -ngl ${compat.recommendedNgl}).`
      );
    } catch (e) {
      setFeedback(e instanceof Error ? e.message : "Invalid GGUF file");
    }
  };

  const handleImportCubism = async () => {
    const picked = await openDialog({
      filters: [{ name: "Cubism SDK ZIP or Core", extensions: ["zip", "js", "dll", "dylib", "so"] }],
    });
    if (typeof picked !== "string") return;
    const res = await importCubismCore(picked);
    setFeedback(
      res.success
        ? `Cubism Core imported (${res.corePath ?? "ready"}).`
        : res.error || "Could not import Cubism Core."
    );
    await refresh();
  };

  const handleImportAvatar = async () => {
    setImportingAvatar(true);
    try {
      const formats = await getSylphiraFormats().catch((): string[] => []);
      const filters = [{ name: "Live2D model ZIP", extensions: ["zip"] }];
      if (formats.includes("vrm")) filters.push({ name: "Experimental VRM model", extensions: ["vrm"] });
      const picked = await openDialog({ filters });
      if (typeof picked !== "string") return;
      if (/\.vrm$/i.test(picked)) {
        const slug = await importVrmAvatar(picked);
        setFeedback(`Imported VRM avatar "${slug}".`);
      } else {
        const res = await importAvatarZip(picked);
        setFeedback(
          res.success
            ? `Imported avatar "${res.avatarName}"${res.presetWritten ? " with DeepSeek-chan UTF-8 expression preset!" : "."}`
            : res.error || "Could not import avatar ZIP."
        );
      }
      await refresh();
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setImportingAvatar(false);
    }
  };

  const activeAvatar =
    live2d?.avatars.find((a) => a.slug === (settings.activeAvatarSlug ?? live2d.activeAvatarSlug)) ??
    live2d?.avatars[0] ??
    null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-sm p-4">
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col rounded-xl border border-[var(--mana-border)] bg-[var(--mana-bg)] text-[var(--mana-text)] shadow-2xl overflow-hidden text-xs">
        <div className="px-5 py-4 border-b border-[var(--mana-border)] bg-[var(--mana-panel)]">
          <h2 className="text-base font-semibold">Welcome to Mana v2.0.0 — Setup Checklist</h2>
          <p className="text-[11px] text-[var(--mana-muted)] mt-0.5">
            Local-first AI companion. Everything stays on your device — no mandatory cloud services or telemetry.
          </p>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-3">
          {/* 1. Hardware & Inference */}
          <div className="p-3.5 rounded-xl bg-[var(--mana-panel)] border border-[var(--mana-border)] space-y-2">
            <div className="flex items-center gap-2 font-semibold text-sm">
              <Cpu className="w-4 h-4 text-[var(--mana-accent)]" />
              <span>1. Hardware &amp; Inference Backend</span>
            </div>
            {hw ? (
              <div className="space-y-1 text-[11px] text-[var(--mana-muted)]">
                <div>
                  OS: <strong className="text-[var(--mana-text)]">{hw.os} ({hw.arch})</strong> · CPU: {hw.cpuBrand} ({hw.cpuCores} cores) · RAM: {Math.round(hw.ramTotalMb / 1024)} GB
                </div>
                <div>
                  Recommended Accelerator:{" "}
                  <strong className="text-[var(--mana-accent)] uppercase">{hw.recommendedBackend}</strong>{" "}
                  (Suggested tier: {hw.recommendedModelTier})
                </div>
                {hw.gpus.map((g, i) => (
                  <div key={i}>
                    GPU: {g.name} · {g.vramTotalMb ? `${g.vramTotalMb} MB` : "Shared"} {g.unifiedMemory ? "(Unified Memory)" : ""}
                  </div>
                ))}
                {hw.diagnostics.map((d, i) => (
                  <div key={i} className="text-[var(--mana-warn)]">{d}</div>
                ))}
              </div>
            ) : (
              <div className="text-[var(--mana-muted)]">Probing system hardware...</div>
            )}
          </div>

          {/* 2. Local AI & Voice */}
          <div className="p-3.5 rounded-xl bg-[var(--mana-panel)] border border-[var(--mana-border)] space-y-2">
            <div className="font-semibold text-sm">2. Local AI Models &amp; Voice</div>
            <div className="text-[11px] text-[var(--mana-muted)]">
              Local GGUF Models Found: <strong className="text-[var(--mana-text)]">{ggufs.filter((g) => g.validGgufHeader).length}</strong> · {backendStarting ? "Starting local backend…" : voiceReady}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={backendStarting}
                onClick={() => void handleChooseGguf()}
                className="px-3 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)] hover:border-[var(--mana-accent)] disabled:opacity-50"
              >
                Choose GGUF File...
              </button>
              <button
                type="button"
                onClick={() => void openUserFolder("models")}
                className="flex items-center gap-1 px-3 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
              >
                <FolderOpen className="w-3.5 h-3.5" /> Open Models Folder
              </button>
            </div>
            {!backendStarting && <LocalAiSetup client={client} hardware={hw} scanRevision={localScanRevision} />}
          </div>

          {/* 3. Live2D Cubism Core */}
          <div className="p-3.5 rounded-xl bg-[var(--mana-panel)] border border-[var(--mana-border)] space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-sm">3. Live2D Runtime (Cubism Core)</span>
              {live2d?.nativeCoreInstalled ? (
                <span className="flex items-center gap-1 text-[var(--mana-green)]"><CheckCircle2 className="w-3.5 h-3.5" /> Native Core installed</span>
              ) : (
                <span className="flex items-center gap-1 text-[var(--mana-warn)]"><AlertTriangle className="w-3.5 h-3.5" /> Native Core needed for playback</span>
              )}
            </div>
            <p className="text-[11px] text-[var(--mana-muted)]">
              Sylphira animates your Live2D avatar inside Mana. Import the native Core library for your operating system or a Cubism SDK for Native ZIP that contains it. Mana shows a static preview until Native Core is installed.
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void openUrl("https://www.live2d.com/en/sdk/download/native/")}
                className="px-3 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
              >
                Open Native SDK Page
              </button>
              <button
                type="button"
                onClick={() => void handleImportCubism()}
                className="flex items-center gap-1 px-3 py-1.5 rounded bg-[var(--mana-accent)] text-white"
              >
                <Upload className="w-3.5 h-3.5" /> Import Cubism SDK or Core…
              </button>
            </div>
          </div>

          {/* 4. Desktop avatar import */}
          <div className="p-3.5 rounded-xl bg-[var(--mana-panel)] border border-[var(--mana-border)] space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-sm flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-[var(--mana-accent)]" />
                4. Desktop Avatar
              </span>
              <span className="text-[11px] text-[var(--mana-muted)]">
                {live2d?.avatars.length ? `${live2d.avatars.length} avatar(s)` : "No avatars imported"}
              </span>
            </div>
            <p className="text-[11px] text-[var(--mana-muted)]">
              Import a Live2D model ZIP to use the avatar in chat and in the desktop companion.
            </p>
            <div className="flex items-start gap-3">
              {activeAvatar?.previewImageUrl && (
                <img
                  src={activeAvatar.previewImageUrl}
                  alt={activeAvatar.slug}
                  className="w-10 h-10 rounded-lg object-contain border border-[var(--mana-border)] bg-[var(--mana-panel2)] shrink-0"
                />
              )}
              <p className="text-[11px] text-[var(--mana-muted)]">
                DeepSeek-chan (大肥鱼) — Art: 神宫凉子, Live2D Rig: 霓虹猫_NeonNeko. Download from the creator&apos;s page and import the ZIP; UTF-8 expression presets (IDLE, 爱心眼, 流泪, 黑脸, 屑屑眼, EyeSmile) are wired automatically.
              </p>
            </div>
            {live2d && live2d.avatars.length > 0 && (
              <div className="grid grid-cols-3 gap-2 pt-1">
                {live2d.avatars.map((av) => (
                  <AvatarGalleryCard
                    key={av.slug}
                    avatar={av}
                    active={activeAvatar?.slug === av.slug}
                    onSelect={(slug) =>
                      void onUpdateSettings({ ...settings, activeAvatarSlug: slug })
                    }
                  />
                ))}
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void openUrl("https://vgen.co/KAMIYA/product/deepseek-chan-deepseek-free-live2d-model-layered-psd-psd/1c55a71a-2747-4616-819d-2dc0a934089d")}
                className="px-3 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
              >
                Open Creator Page (神宫凉子)
              </button>
              <button
                type="button"
                onClick={() => void handleImportAvatar()}
                disabled={importingAvatar}
                className="flex items-center gap-1 px-3 py-1.5 rounded bg-[var(--mana-accent)] text-white disabled:opacity-50"
              >
                <Upload className="w-3.5 h-3.5" /> {importingAvatar ? "Importing avatar…" : "Import avatar…"}
              </button>
            </div>
          </div>

          {/* 5. v1.0.0 Migration */}
          {migration?.v1Detected && (
            <div className="p-3.5 rounded-xl bg-[var(--mana-panel)] border border-[var(--mana-accent)]/50 space-y-2">
              <div className="flex items-center gap-2 font-semibold text-sm">
                <HardDrive className="w-4 h-4 text-[var(--mana-accent)]" />
                <span>5. v1.0.0 Data Migration Detected</span>
              </div>
              <p className="text-[11px] text-[var(--mana-muted)]">
                {migration.v2Migrated
                  ? "Your v1.0.0 settings & data have been safely migrated (originals preserved)."
                  : "Existing Mana v1.0.0 data found. Migrate settings & tokens safely without deleting v1.0.0 files."}
              </p>
              {!migration.v2Migrated && (
                <button
                  type="button"
                  onClick={async () => {
                    const res = await runV1Migration();
                    setFeedback(res.success ? `Migrated safely! Backup at ${res.backupPath}` : res.error || "Migration failed");
                    await refresh();
                  }}
                  className="px-3 py-1.5 rounded bg-[var(--mana-accent)] text-white"
                >
                  Backup &amp; Migrate v1.0.0 Data
                </button>
              )}
            </div>
          )}

          {feedback && (
            <div className="p-2.5 rounded-lg bg-[var(--mana-panel2)] border border-[var(--mana-accent)] text-[11px]">
              {feedback}
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-[var(--mana-border)] bg-[var(--mana-panel)] flex items-center justify-between">
          <label className="flex items-center gap-2 text-[var(--mana-muted)] cursor-pointer">
            <input
              type="checkbox"
              checked={settings.firstRunWizardDismissed}
              onChange={(e) =>
                void onUpdateSettings({ ...settings, firstRunWizardDismissed: e.target.checked })
              }
            />
            Don&apos;t show automatically on startup
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => {
                void refresh();
                setLocalScanRevision((revision) => revision + 1);
              }}
              className="px-3 py-1.5 rounded bg-[var(--mana-panel2)] border border-[var(--mana-border)]"
            >
              Recheck
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-1.5 rounded bg-[var(--mana-accent)] text-white font-medium"
            >
              Finish
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
