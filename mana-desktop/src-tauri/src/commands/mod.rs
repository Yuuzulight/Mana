use crate::hardware::{
    check_model_compatibility, detect_hardware_profile, HardwareProfile, ModelCompatibility,
};
use crate::live2d::importer::{
    get_live2d_status, import_avatar_zip, import_cubism_core, AvatarImportResult,
    CubismCoreImportResult, Live2DStatus,
};
use crate::migration::{
    export_portable_backup, inspect_v1_migration_status, restore_portable_backup,
    run_v1_to_v2_migration, MigrationResult, MigrationStatus,
};
use crate::platform::{
    desktop_guard::DesktopInputGuard, detect_platform_info, paths::ManaPaths, PlatformInfo,
};
use crate::services::{BackendConnectionInfo, ServiceManager, ServiceRowStatus};
use crate::settings::ManaSettings;
use crate::voice::{list_audio_devices, AudioDevicesReport};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

pub struct AppState {
    pub paths: ManaPaths,
    pub settings: Mutex<ManaSettings>,
    pub services: Arc<ServiceManager>,
    pub desktop_guard: DesktopInputGuard,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredGguf {
    pub name: String,
    pub path: String,
    pub size_mb: u64,
    pub valid_gguf_header: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckReport {
    pub enabled: bool,
    pub update_available: bool,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub error: Option<String>,
}

#[tauri::command]
pub fn set_desktop_control_guard(app: AppHandle, state: State<'_, AppState>, armed: bool) -> bool {
    state.desktop_guard.set_armed(armed, Some(app))
}

#[tauri::command]
pub fn get_backend_connection(state: State<'_, AppState>) -> BackendConnectionInfo {
    state.services.connection_info()
}

#[tauri::command]
pub fn get_service_status(state: State<'_, AppState>) -> Vec<ServiceRowStatus> {
    state.services.get_statuses()
}

#[tauri::command]
pub fn get_backend_logs(state: State<'_, AppState>) -> Vec<String> {
    state.services.get_logs()
}

#[tauri::command]
pub async fn restart_backend(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let settings = state.settings.lock().unwrap().clone();
    state.services.restart_backend(app, settings).await;
    Ok(())
}

#[tauri::command]
pub fn get_platform_info() -> PlatformInfo {
    detect_platform_info()
}

#[tauri::command]
pub fn get_hardware_profile() -> HardwareProfile {
    detect_hardware_profile()
}

#[tauri::command]
pub fn validate_gguf_model(path: String) -> Result<ModelCompatibility, String> {
    let p = Path::new(&path);
    if !p.is_file() {
        return Err("Model file does not exist.".to_string());
    }
    if !has_gguf_magic(p) {
        return Err("Selected file does not have a valid GGUF magic header.".to_string());
    }
    let meta = std::fs::metadata(p).map_err(|e| e.to_string())?;
    let hw = detect_hardware_profile();
    Ok(check_model_compatibility(meta.len(), &hw))
}

#[tauri::command]
pub fn scan_local_ggufs(state: State<'_, AppState>) -> Vec<DiscoveredGguf> {
    let mut dirs_to_scan = vec![
        state.paths.user_models_dir(),
        state.paths.root_dir.join("tools"),
    ];
    if let Some(home) = dirs::home_dir() {
        dirs_to_scan.push(home.join("Downloads"));
        dirs_to_scan.push(home.join(".cache").join("lm-studio").join("models"));
        dirs_to_scan.push(home.join("models"));
    }

    let mut found = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for dir in dirs_to_scan {
        if !dir.is_dir() {
            continue;
        }
        collect_ggufs(&dir, 0, 3, &mut seen, &mut found);
    }
    found.sort_by(|a, b| a.name.cmp(&b.name));
    found
}

fn collect_ggufs(
    dir: &Path,
    depth: usize,
    max_depth: usize,
    seen: &mut std::collections::HashSet<PathBuf>,
    out: &mut Vec<DiscoveredGguf>,
) {
    if depth > max_depth {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_ggufs(&p, depth + 1, max_depth, seen, out);
        } else if p
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("gguf"))
            .unwrap_or(false)
        {
            let canon = std::fs::canonicalize(&p).unwrap_or_else(|_| p.clone());
            if !seen.insert(canon.clone()) {
                continue;
            }
            let size_mb = entry.metadata().map(|m| m.len() / (1024 * 1024)).unwrap_or(0);
            let name = p
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            out.push(DiscoveredGguf {
                name,
                path: canon.to_string_lossy().to_string(),
                size_mb,
                valid_gguf_header: has_gguf_magic(&canon),
            });
        }
    }
}

fn has_gguf_magic(path: &Path) -> bool {
    use std::io::Read;
    let Ok(mut f) = std::fs::File::open(path) else { return false };
    let mut magic = [0u8; 4];
    f.read_exact(&mut magic).is_ok() && &magic == b"GGUF"
}

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> ManaSettings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
pub fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: ManaSettings,
) -> Result<ManaSettings, String> {
    let path = state.paths.v2_settings_path();
    settings.save(&path)?;
    *state.settings.lock().unwrap() = settings.clone();
    let _ = app.emit("settings-updated", &settings);
    Ok(settings)
}

#[tauri::command]
pub fn get_audio_devices() -> AudioDevicesReport {
    list_audio_devices()
}

#[tauri::command]
pub fn get_live2d_status_cmd(state: State<'_, AppState>) -> Live2DStatus {
    let settings = state.settings.lock().unwrap();
    get_live2d_status(
        &state.paths.active_avatars_dir(),
        &state.paths.user_cubism_core_dir(),
        settings.active_avatar_slug.as_deref(),
    )
}

#[tauri::command]
pub fn import_avatar_zip_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    zip_path: String,
) -> AvatarImportResult {
    let res = import_avatar_zip(Path::new(&zip_path), &state.paths.user_avatars_dir());
    if res.success {
        if let Some(slug) = &res.avatar_name {
            let mut s = state.settings.lock().unwrap();
            s.active_avatar_slug = Some(slug.clone());
            let _ = s.save(&state.paths.v2_settings_path());
        }
        let _ = app.emit("live2d-updated", ());
    }
    res
}

#[tauri::command]
pub fn import_cubism_core_cmd(
    app: AppHandle,
    state: State<'_, AppState>,
    source_path: String,
) -> CubismCoreImportResult {
    let res = import_cubism_core(Path::new(&source_path), &state.paths.user_cubism_core_dir());
    if res.success {
        let _ = app.emit("live2d-updated", ());
    }
    res
}

#[tauri::command]
pub fn get_migration_status_cmd(state: State<'_, AppState>) -> MigrationStatus {
    inspect_v1_migration_status(
        &state.paths.migration_state_dir(),
        &state.paths.v1_settings_path(),
    )
}

#[tauri::command]
pub fn run_v1_migration_cmd(state: State<'_, AppState>) -> MigrationResult {
    let res = run_v1_to_v2_migration(
        &state.paths.migration_state_dir(),
        &state.paths.v1_settings_path(),
        &state.paths.v2_settings_path(),
    );
    if res.success {
        let reloaded = ManaSettings::load(&state.paths.v2_settings_path());
        *state.settings.lock().unwrap() = reloaded;
    }
    res
}

#[tauri::command]
pub fn export_portable_backup_cmd(
    state: State<'_, AppState>,
    dest_zip: String,
) -> Result<usize, String> {
    export_portable_backup(&state.paths.user_data_dir, Path::new(&dest_zip))
}

#[tauri::command]
pub fn restore_portable_backup_cmd(
    state: State<'_, AppState>,
    zip_path: String,
) -> Result<usize, String> {
    let count = restore_portable_backup(Path::new(&zip_path), &state.paths.user_data_dir)?;
    let reloaded = ManaSettings::load(&state.paths.v2_settings_path());
    *state.settings.lock().unwrap() = reloaded;
    Ok(count)
}

#[tauri::command]
pub fn companion_region_snapshot() -> serde_json::Value {
    #[cfg(windows)]
    return serde_json::json!(crate::presence::snapshot());
    #[cfg(not(windows))]
    serde_json::json!({ "version": 0, "compact": false })
}

#[tauri::command]
pub fn set_companion_visible(app: AppHandle, visible: bool) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("companion") {
        if visible {
            crate::show_companion(&win).map_err(|e| e.to_string())?;
        } else {
            #[cfg(windows)]
            crate::presence::hide(&app);
            #[cfg(not(windows))]
            win.hide().map_err(|e| e.to_string())?;
        }
    }
    if let Some(cap) = app.get_webview_window("captions") {
        if !visible {
            let _ = cap.hide();
        }
    }
    Ok(())
}

#[tauri::command]
pub fn set_companion_click_through(app: AppHandle, ignore: bool) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window("companion") {
        #[cfg(windows)]
        {
            win.state::<AppState>().settings.lock().unwrap().avatar_click_through = ignore;
            return Ok(true);
        }
        #[cfg(not(windows))]
        if win.set_ignore_cursor_events(ignore).is_err() {
            return Ok(false);
        }
        #[cfg(not(windows))]
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
pub fn open_quick_entry(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("quick-entry") {
        win.show().map_err(|e| e.to_string())?;
        win.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn open_artifact_viewer(
    app: AppHandle,
    payload: serde_json::Value,
) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("artifact-viewer") {
        win.show().map_err(|e| e.to_string())?;
        win.set_focus().map_err(|e| e.to_string())?;
        let _ = app.emit_to("artifact-viewer", "artifact-open", payload);
    }
    Ok(())
}

#[tauri::command]
pub fn open_user_folder(state: State<'_, AppState>, which: String) -> Result<(), String> {
    let dir = match which.as_str() {
        "models" => state.paths.user_models_dir(),
        "avatars" => state.paths.user_avatars_dir(),
        "data" => state.paths.user_data_dir.clone(),
        "logs" => state.paths.logs_dir.clone(),
        _ => return Err("Unknown folder key".to_string()),
    };
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    tauri_plugin_opener::open_path(dir, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn emit_companion_state(app: AppHandle, payload: serde_json::Value) {
    let _ = app.emit_to("companion", "companion-state", payload.clone());
    let _ = app.emit_to("captions", "companion-state", payload);
}

#[tauri::command]
pub fn emit_lip_sync(app: AppHandle, open: f32, form: f32) {
    let _ = app.emit_to("companion", "lip-sync", serde_json::json!({ "open": open, "form": form }));
}

#[tauri::command]
pub async fn check_for_updates_cmd(app: AppHandle) -> UpdateCheckReport {
    if std::env::var("MANA_AUTO_UPDATE_ENABLED").as_deref() == Ok("0") {
        return UpdateCheckReport {
            enabled: false,
            update_available: false,
            version: None,
            notes: None,
            error: Some("Auto-update disabled via MANA_AUTO_UPDATE_ENABLED=0".to_string()),
        };
    }

    use tauri_plugin_updater::UpdaterExt;
    let Ok(updater) = app.updater() else {
        return UpdateCheckReport {
            enabled: false,
            update_available: false,
            version: None,
            notes: None,
            error: Some("Updater not configured for this build.".to_string()),
        };
    };

    match updater.check().await {
        Ok(Some(update)) => UpdateCheckReport {
            enabled: true,
            update_available: true,
            version: Some(update.version.clone()),
            notes: update.body.clone(),
            error: None,
        },
        Ok(None) => UpdateCheckReport {
            enabled: true,
            update_available: false,
            version: None,
            notes: None,
            error: None,
        },
        Err(e) => UpdateCheckReport {
            enabled: true,
            update_available: false,
            version: None,
            notes: None,
            error: Some(e.to_string()),
        },
    }
}
