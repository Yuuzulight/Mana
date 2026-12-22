use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

/// Complete cross-platform settings schema matching every preference from v1.0.0
/// `ManaSettingsStore.cs` and `ManaThemeSettings.cs`, plus v2.0.0 hardware/migration fields.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ManaSettings {
    pub schema_version: u32,
    pub backend_base_url: String,
    pub theme_preset: String,
    pub accent_hex: Option<String>,
    pub user_name: Option<String>,
    pub wake_prefilter: Option<String>,
    pub wake_word_required: bool,
    pub echo_cancellation: bool,
    pub silence_buffer_ms: Option<i64>,
    pub vad_threshold: Option<f32>,
    pub local_only: bool,
    pub no_check_ins: bool,
    pub barge_in_mode: String,
    pub voiceprint_gate: Option<String>,
    pub speaker_threshold: Option<f32>,
    pub active_preset_id: Option<String>,
    pub companion_anchor: String,
    pub companion_offsets: HashMap<String, i32>,
    pub companion_auto_pass: bool,
    pub game_processes: Vec<String>,
    pub avatar_click_through: bool,
    pub music_enabled: bool,
    pub music_apps: String,
    pub music_threshold: u8,
    pub avatar_left: Option<i32>,
    pub avatar_top: Option<i32>,
    pub hotkeys: HashMap<String, String>,
    pub chat_bubbles: bool,
    pub captions: Option<bool>,
    pub dictate_anywhere: bool,
    pub dictate_key: Option<String>,
    pub dictate_hold_threshold_ms: Option<i32>,
    pub avatar_hides_with_chat: bool,
    pub show_avatar: bool,
    pub show_hud_rings: bool,
    pub rings_only: bool,
    pub gaming_mode_detection: bool,
    pub hold_speech_during_audio: bool,
    pub camera_snapshots: bool,
    pub keep_voice_clips: bool,
    pub camera_snapshot_folder: Option<String>,
    pub desktop_action_folders: Option<Vec<String>>,
    pub add_ons_allowed: Vec<String>,
    pub pinned_chats: Vec<String>,
    pub seen_chats: HashMap<String, String>,
    pub chats_seen_since: Option<String>,
    pub avatar_framing: String,
    pub overlay_framing: String,
    pub overlay_scale: f32,
    pub last_session_id: Option<String>,
    pub last_session_auto: bool,
    pub rail_tool: Option<String>,
    pub rail_tool_pinned: bool,
    pub rail_tool_width: Option<i32>,
    pub settings_group: String,
    pub first_run_wizard_dismissed: bool,
    pub inference_backend_override: Option<String>,
    pub gpu_layers_override: Option<i32>,
    pub audio_input_device: Option<String>,
    pub audio_output_device: Option<String>,
    pub start_on_login: bool,
    pub auto_check_updates: bool,
    pub active_avatar_slug: Option<String>,
}

impl Default for ManaSettings {
    fn default() -> Self {
        Self {
            schema_version: 2,
            backend_base_url: "http://127.0.0.1:5005".to_string(),
            theme_preset: "mana".to_string(),
            accent_hex: None,
            user_name: None,
            wake_prefilter: None,
            wake_word_required: false,
            echo_cancellation: true,
            silence_buffer_ms: None,
            vad_threshold: None,
            local_only: false,
            no_check_ins: false,
            barge_in_mode: "minWords".to_string(),
            voiceprint_gate: None,
            speaker_threshold: None,
            active_preset_id: None,
            companion_anchor: "free".into(),
            companion_offsets: HashMap::new(),
            companion_auto_pass: false,
            game_processes: vec![],
            avatar_click_through: false,
            music_enabled: false,
            music_apps: String::new(),
            music_threshold: 15,
            avatar_left: None,
            avatar_top: None,
            hotkeys: HashMap::from([
                ("lookAtScreen".to_string(), "Ctrl+Alt+Shift+M".to_string()),
                ("quickEntry".to_string(), "Ctrl+Alt+Space".to_string()),
            ]),
            chat_bubbles: false,
            captions: None,
            dictate_anywhere: false,
            dictate_key: None,
            dictate_hold_threshold_ms: None,
            avatar_hides_with_chat: true,
            show_avatar: true,
            show_hud_rings: false,
            rings_only: false,
            gaming_mode_detection: true,
            hold_speech_during_audio: true,
            camera_snapshots: false,
            keep_voice_clips: false,
            camera_snapshot_folder: None,
            desktop_action_folders: None,
            add_ons_allowed: Vec::new(),
            pinned_chats: Vec::new(),
            seen_chats: HashMap::new(),
            chats_seen_since: None,
            avatar_framing: "waist".to_string(),
            overlay_framing: "full".to_string(),
            overlay_scale: 1.0,
            last_session_id: None,
            last_session_auto: false,
            rail_tool: None,
            rail_tool_pinned: false,
            rail_tool_width: None,
            settings_group: "general".to_string(),
            first_run_wizard_dismissed: false,
            inference_backend_override: None,
            gpu_layers_override: None,
            audio_input_device: None,
            audio_output_device: None,
            start_on_login: false,
            auto_check_updates: true,
            active_avatar_slug: None,
        }
    }
}

impl ManaSettings {
    pub fn has_companion_layer(&self) -> bool {
        self.show_avatar || self.show_hud_rings || self.rings_only
    }

    pub fn load(path: &Path) -> Self {
        match std::fs::read_to_string(path) {
            Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
            Err(_) => Self::default(),
        }
    }

    pub fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let json = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, path).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn settings_roundtrip_and_corrupt_fallback() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("v2-settings.json");
        let mut s = ManaSettings::default();
        s.user_name = Some("Yuuzu".to_string());
        s.theme_preset = "manaNight".to_string();
        s.save(&path).unwrap();

        let loaded = ManaSettings::load(&path);
        assert_eq!(loaded.user_name.as_deref(), Some("Yuuzu"));
        assert_eq!(loaded.theme_preset, "manaNight");

        std::fs::write(&path, "{broken json").unwrap();
        let fallback = ManaSettings::load(&path);
        assert_eq!(fallback.theme_preset, "mana");
    }
}

#[test]
fn tray_requires_a_visible_companion_layer() {
    let mut settings = ManaSettings::default();
    assert!(settings.has_companion_layer());
    settings.show_avatar = false;
    assert!(!settings.has_companion_layer());
    settings.show_hud_rings = true;
    assert!(settings.has_companion_layer());
    settings.show_hud_rings = false;
    settings.rings_only = true;
    assert!(settings.has_companion_layer());
}
