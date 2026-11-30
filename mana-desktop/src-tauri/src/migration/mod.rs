use crate::platform::credentials;
use crate::settings::ManaSettings;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use zip::write::SimpleFileOptions;
use zip::{ZipArchive, ZipWriter};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationStatus {
    pub v1_detected: bool,
    pub v1_settings_path: String,
    pub v2_migrated: bool,
    pub backup_path: Option<String>,
    pub migrated_at: Option<String>,
    pub has_avatars: bool,
    pub has_models: bool,
    pub has_node_bot_data: bool,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MigrationJournal {
    schema_version: u32,
    migrated_at: String,
    source_v1_settings: String,
    backup_path: String,
    completed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationResult {
    pub success: bool,
    pub backup_path: Option<String>,
    pub settings_migrated: bool,
    pub admin_token_migrated: bool,
    pub notes: Vec<String>,
    pub error: Option<String>,
}

pub fn inspect_v1_migration_status(user_data_dir: &Path, v1_settings_path: &Path) -> MigrationStatus {
    let journal_path = user_data_dir.join("migration-state.json");
    let journal: Option<MigrationJournal> = std::fs::read_to_string(&journal_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok());

    let v1_detected = v1_settings_path.is_file()
        || user_data_dir.join("node-bot-data").is_dir()
        || user_data_dir.join("mana.env").is_file();

    let mut notes = Vec::new();
    if v1_detected && journal.as_ref().map(|j| j.completed).unwrap_or(false) {
        notes.push("v1.0.0 settings migrated; original v1.0.0 files preserved untouched for rollback safety.".to_string());
    } else if v1_detected {
        notes.push("v1.0.0 installation data detected. Ready for safe non-destructive migration.".to_string());
    }

    MigrationStatus {
        v1_detected,
        v1_settings_path: v1_settings_path.to_string_lossy().to_string(),
        v2_migrated: journal.as_ref().map(|j| j.completed).unwrap_or(false),
        backup_path: journal.as_ref().map(|j| j.backup_path.clone()),
        migrated_at: journal.as_ref().map(|j| j.migrated_at.clone()),
        has_avatars: user_data_dir.join("avatars").is_dir(),
        has_models: user_data_dir.join("models").is_dir(),
        has_node_bot_data: user_data_dir.join("node-bot-data").is_dir(),
        notes,
    }
}

/// Safely migrates v1.0.0 `native-launcher-settings.json` into `v2-settings.json`
/// without ever deleting or modifying v1.0.0 files, creating a timestamped backup first
/// and recording a resumable `migration-state.json` journal.
pub fn run_v1_to_v2_migration(
    user_data_dir: &Path,
    v1_settings_path: &Path,
    v2_settings_path: &Path,
) -> MigrationResult {
    if let Err(e) = std::fs::create_dir_all(user_data_dir) {
        return MigrationResult {
            success: false,
            backup_path: None,
            settings_migrated: false,
            admin_token_migrated: false,
            notes: vec![],
            error: Some(format!("Cannot access user data directory: {e}")),
        };
    }

    let stamp = Utc::now().format("%Y%m%d-%H%M%S").to_string();
    let backup_dir = user_data_dir.join("backups").join(format!("v1-pre-v2-{stamp}"));
    if let Err(e) = std::fs::create_dir_all(&backup_dir) {
        return MigrationResult {
            success: false,
            backup_path: None,
            settings_migrated: false,
            admin_token_migrated: false,
            notes: vec![],
            error: Some(format!("Failed to create pre-migration backup directory: {e}")),
        };
    }

    let mut notes = Vec::new();
    // Backup v1 settings & mana.env & v2 settings if present
    for (src, name) in [
        (v1_settings_path.to_path_buf(), "native-launcher-settings.json"),
        (user_data_dir.join("mana.env"), "mana.env"),
        (v2_settings_path.to_path_buf(), "v2-settings.pre.json"),
    ] {
        if src.is_file() {
            let _ = std::fs::copy(&src, backup_dir.join(name));
        }
    }

    let journal_path = user_data_dir.join("migration-state.json");
    let mut journal = MigrationJournal {
        schema_version: 2,
        migrated_at: Utc::now().to_rfc3339(),
        source_v1_settings: v1_settings_path.to_string_lossy().to_string(),
        backup_path: backup_dir.to_string_lossy().to_string(),
        completed: false,
    };
    let _ = std::fs::write(&journal_path, serde_json::to_string_pretty(&journal).unwrap_or_default());

    let mut settings = ManaSettings::load(v2_settings_path);
    let mut settings_migrated = false;
    let mut admin_token_migrated = false;

    if v1_settings_path.is_file() {
        match std::fs::read_to_string(v1_settings_path) {
            Ok(raw) => match serde_json::from_str::<serde_json::Value>(&raw) {
                Ok(v1) => {
                    apply_v1_json_to_v2(&v1, &mut settings);
                    settings_migrated = true;
                    notes.push("Mapped v1.0.0 settings to v2-settings.json.".to_string());

                    if let Some(plain) = v1.get("AdminToken").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                        if credentials::store_secret("admin_token", plain).is_ok() {
                            admin_token_migrated = true;
                            notes.push("Migrated plain v1 AdminToken into OS secure keyring.".to_string());
                        }
                    } else if let Some(enc) = v1.get("AdminTokenProtected").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                        if let Some(dec) = credentials::unprotect_dpapi_base64(enc, "Mana.NativeLauncher.AdminToken") {
                            if credentials::store_secret("admin_token", &dec).is_ok() {
                                admin_token_migrated = true;
                                notes.push("Decrypted v1 DPAPI AdminToken and stored in OS secure keyring.".to_string());
                            }
                        } else {
                            notes.push("v1 AdminTokenProtected could not be decrypted on this host; user can re-enter if needed.".to_string());
                        }
                    }
                }
                Err(e) => notes.push(format!("v1 settings JSON parse skipped ({e}); kept defaults.")),
            },
            Err(e) => notes.push(format!("Could not read v1 settings ({e}).")),
        }
    } else {
        notes.push("No v1 native-launcher-settings.json found; initialized clean v2 settings.".to_string());
    }

    if let Err(e) = settings.save(v2_settings_path) {
        return MigrationResult {
            success: false,
            backup_path: Some(backup_dir.to_string_lossy().to_string()),
            settings_migrated,
            admin_token_migrated,
            notes,
            error: Some(format!("Failed to save v2 settings: {e}")),
        };
    }

    journal.completed = true;
    journal.migrated_at = Utc::now().to_rfc3339();
    let _ = std::fs::write(&journal_path, serde_json::to_string_pretty(&journal).unwrap_or_default());

    MigrationResult {
        success: true,
        backup_path: Some(backup_dir.to_string_lossy().to_string()),
        settings_migrated,
        admin_token_migrated,
        notes,
        error: None,
    }
}

fn apply_v1_json_to_v2(v1: &serde_json::Value, out: &mut ManaSettings) {
    let get_str = |k: &str| v1.get(k).and_then(|v| v.as_str()).map(|s| s.to_string());
    let get_bool = |k: &str| v1.get(k).and_then(|v| v.as_bool());
    let get_f32 = |k: &str| v1.get(k).and_then(|v| v.as_f64()).map(|n| n as f32);
    let get_i32 = |k: &str| v1.get(k).and_then(|v| v.as_i64()).map(|n| n as i32);
    let get_i64 = |k: &str| v1.get(k).and_then(|v| v.as_i64());

    if let Some(v) = get_str("BackendBaseUrl") { out.backend_base_url = v; }
    if let Some(v) = get_str("ThemePreset") { out.theme_preset = v; }
    if let Some(v) = get_str("AccentHex") { out.accent_hex = Some(v); }
    if let Some(v) = get_str("UserName") { out.user_name = Some(v); }
    if let Some(v) = get_str("WakePrefilter") { out.wake_prefilter = Some(v); }
    if let Some(v) = get_bool("WakeWordRequired") { out.wake_word_required = v; }
    if let Some(v) = get_bool("EchoCancellation") { out.echo_cancellation = v; }
    if let Some(v) = get_i64("SilenceBufferMs") { out.silence_buffer_ms = Some(v); }
    if let Some(v) = get_f32("VadThreshold") { out.vad_threshold = Some(v); }
    if let Some(v) = get_bool("LocalOnly") { out.local_only = v; }
    if let Some(v) = get_bool("NoCheckIns") { out.no_check_ins = v; }
    if let Some(v) = get_str("BargeInMode") { out.barge_in_mode = v; }
    if let Some(v) = get_str("VoiceprintGate") { out.voiceprint_gate = Some(v); }
    if let Some(v) = get_f32("SpeakerThreshold") { out.speaker_threshold = Some(v); }
    if let Some(v) = get_str("ActivePresetId") { out.active_preset_id = Some(v); }
    if let Some(v) = get_bool("AvatarClickThrough") { out.avatar_click_through = v; }
    if let Some(v) = get_i32("AvatarLeft") { out.avatar_left = Some(v); }
    if let Some(v) = get_i32("AvatarTop") { out.avatar_top = Some(v); }
    if let Some(v) = get_bool("ChatBubbles") { out.chat_bubbles = v; }
    if let Some(v) = get_bool("Captions") { out.captions = Some(v); }
    if let Some(v) = get_bool("DictateAnywhere") { out.dictate_anywhere = v; }
    if let Some(v) = get_str("DictateKey") { out.dictate_key = Some(v); }
    if let Some(v) = get_i32("DictateHoldThresholdMs") { out.dictate_hold_threshold_ms = Some(v); }
    if let Some(v) = get_bool("AvatarHidesWithChat") { out.avatar_hides_with_chat = v; }
    if let Some(v) = get_bool("ShowAvatar") { out.show_avatar = v; }
    if let Some(v) = get_bool("GamingModeDetection") { out.gaming_mode_detection = v; }
    if let Some(v) = get_bool("HoldSpeechDuringAudio") { out.hold_speech_during_audio = v; }
    if let Some(v) = get_bool("CameraSnapshots") { out.camera_snapshots = v; }
    if let Some(v) = get_bool("KeepVoiceClips") { out.keep_voice_clips = v; }
    if let Some(v) = get_str("CameraSnapshotFolder") { out.camera_snapshot_folder = Some(v); }
    if let Some(v) = get_str("AvatarFraming") { out.avatar_framing = v; }
    if let Some(v) = get_str("OverlayFraming") { out.overlay_framing = v; }
    if let Some(v) = get_f32("OverlayScale") { out.overlay_scale = v; }
    if let Some(v) = get_str("LastSessionId") { out.last_session_id = Some(v); }
    if let Some(v) = get_bool("LastSessionAuto") { out.last_session_auto = v; }
    if let Some(v) = get_str("RailTool") { out.rail_tool = Some(v); }
    if let Some(v) = get_bool("RailToolPinned") { out.rail_tool_pinned = v; }
    if let Some(v) = get_i32("RailToolWidth") { out.rail_tool_width = Some(v); }
    if let Some(v) = get_str("SettingsGroup") { out.settings_group = v; }
    if let Some(v) = get_bool("FirstRunWizardDismissed") { out.first_run_wizard_dismissed = v; }

    if let Some(arr) = v1.get("PinnedChats").and_then(|v| v.as_array()) {
        out.pinned_chats = arr.iter().filter_map(|x| x.as_str().map(String::from)).collect();
    }
    if let Some(arr) = v1.get("AddOnsAllowed").and_then(|v| v.as_array()) {
        out.add_ons_allowed = arr.iter().filter_map(|x| x.as_str().map(String::from)).collect();
    }
    if let Some(obj) = v1.get("Hotkeys").and_then(|v| v.as_object()) {
        let map: HashMap<String, String> = obj
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
            .collect();
        if !map.is_empty() {
            out.hotkeys = map;
        }
    }
    if let Some(obj) = v1.get("SeenChats").and_then(|v| v.as_object()) {
        out.seen_chats = obj
            .iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
            .collect();
    }
}

/// Exports portable user state (settings, mana.env, node-bot-data, avatars) excluding
/// bulky GGUF weights and proprietary Cubism Core binaries.
pub fn export_portable_backup(user_data_dir: &Path, dest_zip: &Path) -> Result<usize, String> {
    let file = File::create(dest_zip).map_err(|e| e.to_string())?;
    let mut zw = ZipWriter::new(file);
    let opts = SimpleFileOptions::default();
    let mut count = 0usize;

    for file_name in ["v2-settings.json", "native-launcher-settings.json", "mana.env"] {
        let p = user_data_dir.join(file_name);
        if p.is_file() {
            let data = std::fs::read(&p).map_err(|e| e.to_string())?;
            zw.start_file(file_name, opts).map_err(|e| e.to_string())?;
            zw.write_all(&data).map_err(|e| e.to_string())?;
            count += 1;
        }
    }

    for dir_name in ["node-bot-data", "avatars"] {
        let dir = user_data_dir.join(dir_name);
        if dir.is_dir() {
            count += add_dir_to_zip(&mut zw, &dir, user_data_dir, opts)?;
        }
    }

    zw.finish().map_err(|e| e.to_string())?;
    Ok(count)
}

pub fn restore_portable_backup(zip_path: &Path, user_data_dir: &Path) -> Result<usize, String> {
    let file = File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = ZipArchive::new(file).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(user_data_dir).map_err(|e| e.to_string())?;
    let mut restored = 0usize;

    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = entry.name().replace('\\', "/");
        if name.starts_with('/') || name.split('/').any(|s| s == ".." || s.contains(':')) {
            return Err(format!("Unsafe backup archive entry: {name}"));
        }
        if entry.is_dir() || name.ends_with('/') {
            continue;
        }
        let dest = user_data_dir.join(PathBuf::from(name.replace('/', std::path::MAIN_SEPARATOR_STR)));
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut buf = Vec::new();
        entry.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        std::fs::write(&dest, buf).map_err(|e| e.to_string())?;
        restored += 1;
    }
    Ok(restored)
}

fn add_dir_to_zip(
    zw: &mut ZipWriter<File>,
    dir: &Path,
    base: &Path,
    opts: SimpleFileOptions,
) -> Result<usize, String> {
    let mut count = 0usize;
    let entries = std::fs::read_dir(dir).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            count += add_dir_to_zip(zw, &p, base, opts)?;
        } else if p.is_file() {
            let rel = p.strip_prefix(base).map_err(|e| e.to_string())?;
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            let data = std::fs::read(&p).map_err(|e| e.to_string())?;
            zw.start_file(rel_str, opts).map_err(|e| e.to_string())?;
            zw.write_all(&data).map_err(|e| e.to_string())?;
            count += 1;
        }
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn v1_migration_preserves_original_and_exports_restores_backup() {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().join("Mana");
        std::fs::create_dir_all(data_dir.join("node-bot-data")).unwrap();
        std::fs::write(data_dir.join("node-bot-data").join("facts.json"), "{\"k\":1}").unwrap();

        let v1_path = data_dir.join("native-launcher-settings.json");
        std::fs::write(
            &v1_path,
            r#"{"UserName":"Yuuzu","LocalOnly":true,"ShowAvatar":true,"OverlayScale":1.25,"PinnedChats":["s1"]}"#,
        )
        .unwrap();
        let v2_path = data_dir.join("v2-settings.json");

        let res = run_v1_to_v2_migration(&data_dir, &v1_path, &v2_path);
        assert!(res.success, "migration failed: {:?}", res.error);
        assert!(res.settings_migrated);
        assert!(v1_path.is_file(), "v1 settings must never be deleted");
        assert!(PathBuf::from(res.backup_path.unwrap()).join("native-launcher-settings.json").is_file());

        let loaded = ManaSettings::load(&v2_path);
        assert_eq!(loaded.user_name.as_deref(), Some("Yuuzu"));
        assert!(loaded.local_only);
        assert_eq!(loaded.pinned_chats, vec!["s1".to_string()]);

        let export_zip = tmp.path().join("mana-backup.zip");
        let count = export_portable_backup(&data_dir, &export_zip).unwrap();
        assert!(count >= 3);

        let restore_dir = tmp.path().join("Restored");
        let restored = restore_portable_backup(&export_zip, &restore_dir).unwrap();
        assert_eq!(restored, count);
        assert!(restore_dir.join("v2-settings.json").is_file());
        assert!(restore_dir.join("node-bot-data").join("facts.json").is_file());
    }

    #[test]
    fn maps_all_real_v1_settings_fields_non_destructively() {
        let tmp = TempDir::new().unwrap();
        let data_dir = tmp.path().join("Mana");
        std::fs::create_dir_all(&data_dir).unwrap();
        let v1_path = data_dir.join("native-launcher-settings.json");
        std::fs::write(
            &v1_path,
            r#"{
                "BackendBaseUrl": "http://127.0.0.1:5005",
                "OverlayFraming": "upperHalf",
                "OverlayScale": 1.5,
                "AvatarLeft": 1994,
                "AvatarTop": 1143,
                "GamingModeDetection": true,
                "HoldSpeechDuringAudio": true,
                "RailTool": "artifacts",
                "SettingsGroup": "models",
                "SeenChats": {"abc": "2026-11-10T18:12:50.769Z"},
                "FirstRunWizardDismissed": false
            }"#,
        )
        .unwrap();
        let v2_path = data_dir.join("v2-settings.json");
        let res = run_v1_to_v2_migration(&data_dir, &v1_path, &v2_path);
        assert!(res.success);

        let loaded = ManaSettings::load(&v2_path);
        assert_eq!(loaded.overlay_framing, "upperHalf");
        assert!((loaded.overlay_scale - 1.5).abs() < 0.01);
        assert_eq!(loaded.avatar_left, Some(1994));
        assert_eq!(loaded.avatar_top, Some(1143));
        assert!(loaded.gaming_mode_detection);
        assert!(loaded.hold_speech_during_audio);
        assert_eq!(loaded.rail_tool.as_deref(), Some("artifacts"));
        assert_eq!(loaded.settings_group, "models");
        assert_eq!(loaded.seen_chats.get("abc").map(String::as_str), Some("2026-11-10T18:12:50.769Z"));
        assert!(!loaded.first_run_wizard_dismissed);
    }
}
