pub mod credentials;
pub mod desktop_guard;
pub mod paths;
pub mod process;
pub mod startup;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub os: String,
    pub arch: String,
    pub display_server: String,
    pub supports_transparent_windows: bool,
    pub supports_click_through: bool,
    pub supports_global_window_position: bool,
    pub webview_engine: String,
    pub limitation_notes: Vec<String>,
}

pub fn detect_platform_info() -> PlatformInfo {
    let os = std::env::consts::OS.to_string();
    let arch = std::env::consts::ARCH.to_string();
    let mut notes = Vec::new();

    let (display_server, transparent, click_through, global_pos, webview_engine) = match os.as_str() {
        "windows" => (
            "win32".to_string(),
            true,
            true,
            true,
            "WebView2 (Chromium)".to_string(),
        ),
        "macos" => (
            "cocoa".to_string(),
            true,
            true,
            true,
            "WKWebView (WebKit)".to_string(),
        ),
        "linux" => {
            let session = std::env::var("XDG_SESSION_TYPE")
                .unwrap_or_else(|_| {
                    if std::env::var("WAYLAND_DISPLAY").is_ok() {
                        "wayland".to_string()
                    } else {
                        "x11".to_string()
                    }
                })
                .to_lowercase();
            let is_wayland = session == "wayland";
            if is_wayland {
                notes.push("Wayland restricts global window coordinate positioning and some compositors limit click-through; compositor-managed positioning is used.".to_string());
            }
            (
                session,
                true,
                !is_wayland,
                !is_wayland,
                "WebKitGTK 4.1".to_string(),
            )
        }
        other => {
            notes.push(format!("Unverified OS target: {other}"));
            (
                "unknown".to_string(),
                false,
                false,
                false,
                "Unknown WebView".to_string(),
            )
        }
    };

    PlatformInfo {
        os,
        arch,
        display_server,
        supports_transparent_windows: transparent,
        supports_click_through: click_through,
        supports_global_window_position: global_pos,
        webview_engine,
        limitation_notes: notes,
    }
}
