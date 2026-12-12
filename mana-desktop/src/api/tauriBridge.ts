import { invoke } from "@tauri-apps/api/core";
import type {
  AudioDevicesReport,
  AvatarImportResult,
  BackendConnectionInfo,
  CubismCoreImportResult,
  DiscoveredGguf,
  HardwareProfile,
  Live2DStatus,
  ManaSettings,
  MigrationResult,
  MigrationStatus,
  ModelCompatibility,
  PlatformInfo,
  ServiceRowStatus,
  UpdateCheckReport,
} from "../types/mana";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function getBackendConnection(): Promise<BackendConnectionInfo> {
  if (!isTauriRuntime()) {
    return { baseUrl: "http://127.0.0.1:5005", launcherKey: "", isLocal: true };
  }
  return invoke<BackendConnectionInfo>("get_backend_connection");
}

export async function getServiceStatus(): Promise<ServiceRowStatus[]> {
  if (!isTauriRuntime()) {
    return [{ key: "backend", label: "Local AI Backend", status: "ready" }];
  }
  return invoke<ServiceRowStatus[]>("get_service_status");
}

export async function getBackendLogs(): Promise<string[]> {
  if (!isTauriRuntime()) return [];
  return invoke<string[]>("get_backend_logs");
}

export async function restartBackend(): Promise<void> {
  if (isTauriRuntime()) await invoke("restart_backend");
}

export async function getPlatformInfo(): Promise<PlatformInfo> {
  if (!isTauriRuntime()) {
    return {
      os: "web",
      arch: "unknown",
      displayServer: "browser",
      supportsTransparentWindows: false,
      supportsClickThrough: false,
      supportsGlobalWindowPosition: false,
      webviewEngine: navigator.userAgent,
      limitationNotes: [],
    };
  }
  return invoke<PlatformInfo>("get_platform_info");
}

export async function getHardwareProfile(): Promise<HardwareProfile> {
  return invoke<HardwareProfile>("get_hardware_profile");
}

export async function validateGgufModel(path: string): Promise<ModelCompatibility> {
  return invoke<ModelCompatibility>("validate_gguf_model", { path });
}

export async function scanLocalGgufs(): Promise<DiscoveredGguf[]> {
  if (!isTauriRuntime()) return [];
  return invoke<DiscoveredGguf[]>("scan_local_ggufs");
}

export async function getSettings(): Promise<ManaSettings> {
  return invoke<ManaSettings>("get_settings");
}

export async function saveSettings(settings: ManaSettings): Promise<ManaSettings> {
  return invoke<ManaSettings>("save_settings", { settings });
}

export async function getAudioDevices(): Promise<AudioDevicesReport> {
  return invoke<AudioDevicesReport>("get_audio_devices");
}

export async function getLive2DStatus(): Promise<Live2DStatus> {
  return invoke<Live2DStatus>("get_live2d_status_cmd");
}

export async function importAvatarZip(zipPath: string): Promise<AvatarImportResult> {
  return invoke<AvatarImportResult>("import_avatar_zip_cmd", { zipPath });
}

export async function getSylphiraFormats(): Promise<string[]> {
  return invoke<string[]>("get_sylphira_formats");
}

export async function importVrmAvatar(sourcePath: string): Promise<string> {
  return invoke<string>("import_vrm_avatar", { sourcePath });
}

export async function importCubismCore(sourcePath: string): Promise<CubismCoreImportResult> {
  return invoke<CubismCoreImportResult>("import_cubism_core_cmd", { sourcePath });
}

export async function getMigrationStatus(): Promise<MigrationStatus> {
  return invoke<MigrationStatus>("get_migration_status_cmd");
}

export async function runV1Migration(): Promise<MigrationResult> {
  return invoke<MigrationResult>("run_v1_migration_cmd");
}

export async function exportPortableBackup(destZip: string): Promise<number> {
  return invoke<number>("export_portable_backup_cmd", { destZip });
}

export async function restorePortableBackup(zipPath: string): Promise<number> {
  return invoke<number>("restore_portable_backup_cmd", { zipPath });
}

export async function setCompanionVisible(visible: boolean): Promise<void> {
  if (isTauriRuntime()) await invoke("set_companion_visible", { visible });
}

export async function setCompanionClickThrough(ignore: boolean): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>("set_companion_click_through", { ignore });
}

export async function openQuickEntry(): Promise<void> {
  if (isTauriRuntime()) await invoke("open_quick_entry");
}

export async function openArtifactViewer(payload: unknown): Promise<void> {
  if (isTauriRuntime()) await invoke("open_artifact_viewer", { payload });
}

export async function openUserFolder(which: "models" | "avatars" | "data" | "logs"): Promise<void> {
  if (isTauriRuntime()) await invoke("open_user_folder", { which });
}

export async function emitCompanionState(payload: Record<string, unknown>): Promise<void> {
  if (isTauriRuntime()) await invoke("emit_companion_state", { payload });
}

export async function emitLipSync(open: number, form: number): Promise<void> {
  if (isTauriRuntime()) await invoke("emit_lip_sync", { open, form });
}

export async function checkForUpdates(): Promise<UpdateCheckReport> {
  return invoke<UpdateCheckReport>("check_for_updates_cmd");
}

// Downloads the signed update, installs it and relaunches. Reports download
// progress as a fraction (0-1) when the server sends a size.
export async function installUpdate(onProgress?: (fraction: number) => void): Promise<void> {
  const { check } = await import("@tauri-apps/plugin-updater");
  const { relaunch } = await import("@tauri-apps/plugin-process");
  const update = await check();
  if (!update) throw new Error("No update available any more.");
  let done = 0;
  let total = 0;
  await update.downloadAndInstall((e) => {
    if (e.event === "Started") total = e.data.contentLength ?? 0;
    else if (e.event === "Progress" && total > 0) {
      done += e.data.chunkLength;
      onProgress?.(Math.min(done / total, 1));
    }
  });
  await relaunch();
}

export async function setDesktopControlGuard(armed: boolean): Promise<boolean> {
  if (!isTauriRuntime()) return armed;
  return invoke<boolean>("set_desktop_control_guard", { armed });
}
