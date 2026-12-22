#[cfg(windows)]
use crate::commands::AppState;
#[cfg(any(windows, test))]
use crate::settings::ManaSettings;
#[cfg(windows)]
use tauri::Manager;

#[cfg(any(windows, test))]
fn allowed(settings: &ManaSettings, name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    settings.music_enabled
        && !matches!(
            lower.as_str(),
            "ffxiv.exe" | "ffxiv_dx11.exe" | "discord.exe" | "discordptb.exe" | "discordcanary.exe"
        )
        && lower.ends_with(".exe")
        && !name.contains(['/', '\\'])
        && settings
            .music_apps
            .split(',')
            .any(|app| app.trim().eq_ignore_ascii_case(name))
}

#[cfg(any(windows, test))]
fn single_owner(hr: i32, pid: u32) -> bool {
    // Only S_OK guarantees a single owner. Other success codes may return the creator PID.
    hr == 0 && pid != 0 && pid != std::process::id()
}

#[cfg(any(windows, test))]
fn above_threshold(peak: f32, percent: u8) -> bool {
    (0.0..=1.0).contains(&peak) && peak >= percent.clamp(1, 100) as f32 / 100.0
}

#[tauri::command]
pub async fn sample_presence(
    window: tauri::WebviewWindow,
    meter: bool,
) -> Option<(f64, f64, Option<bool>)> {
    if window.label() != "companion" || !window.is_visible().ok()? || window.is_minimized().ok()? {
        return None;
    }
    #[cfg(windows)]
    {
        let settings = window.state::<AppState>().settings.lock().unwrap().clone();
        if crate::presence::foreground_game(&settings)
            || (settings.gaming_mode_detection && audio::game_active())
        {
            return None;
        }
    }
    let origin = window.inner_position().ok()?;
    let size = window.inner_size().ok()?;
    if size.width == 0 || size.height == 0 {
        return None;
    }
    let cursor = window.cursor_position().ok();
    let (x, y) = cursor
        .map(|p| {
            (
                (p.x - origin.x as f64) * 2.0 / size.width as f64 - 1.0,
                0.4 - (p.y - origin.y as f64) * 2.0 / size.height as f64,
            )
        })
        .unwrap_or_default();
    let music = meter.then(|| {
        #[cfg(windows)]
        {
            let settings = window.state::<AppState>().settings.lock().unwrap().clone();
            settings.music_enabled
                && !settings.music_apps.trim().is_empty()
                && audio::playing(&settings)
        }
        #[cfg(not(windows))]
        {
            false
        }
    });
    Some((x, y, music))
}

#[cfg(windows)]
mod audio {
    use super::*;
    use windows::{
        core::{Interface, Result, PWSTR},
        Win32::{
            Foundation::CloseHandle,
            Media::Audio::{Endpoints::IAudioMeterInformation, *},
            System::{Com::*, Threading::*},
            UI::Shell::{SHQueryUserNotificationState, QUNS_RUNNING_D3D_FULL_SCREEN},
        },
    };

    pub fn game_active() -> bool {
        unsafe { SHQueryUserNotificationState().ok() == Some(QUNS_RUNNING_D3D_FULL_SCREEN) }
    }

    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }

    // One synchronous sample per invocation. No COM object crosses an await or outlives its apartment.
    pub fn playing(settings: &ManaSettings) -> bool {
        unsafe {
            if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
                return false;
            }
            let _guard = Apartment;
            sample(settings).unwrap_or(false)
        }
    }

    unsafe fn sample(settings: &ManaSettings) -> Result<bool> {
        let devices: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let endpoint = devices.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
        let manager: IAudioSessionManager2 = endpoint.Activate(CLSCTX_ALL, None)?;
        let sessions = manager.GetSessionEnumerator()?;
        for index in 0..sessions.GetCount()? {
            if let Ok(session) = sessions.GetSession(index) {
                if matches_session(settings, session).unwrap_or(false) {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    unsafe fn matches_session(
        settings: &ManaSettings,
        session: IAudioSessionControl,
    ) -> Result<bool> {
        if session.GetState()? != AudioSessionStateActive {
            return Ok(false);
        }
        let control = session.cast::<IAudioSessionControl2>()?;
        let mut pid = 0;
        // The generated Result<u32> wrapper discards AUDCLNT_S_NO_SINGLE_PROCESS.
        let hr = (control.vtable().GetProcessId)(control.as_raw(), &mut pid);
        if !single_owner(hr.0, pid) {
            return Ok(false);
        }
        let mut path = [0u16; 4096];
        let mut len = path.len() as u32;
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)?;
        let result = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(path.as_mut_ptr()),
            &mut len,
        );
        let _ = CloseHandle(handle);
        result?;
        let path = String::from_utf16_lossy(&path[..len as usize]);
        let name = path.rsplit('\\').next().unwrap_or_default();
        Ok(allowed(settings, name)
            && above_threshold(
                session.cast::<IAudioMeterInformation>()?.GetPeakValue()?,
                settings.music_threshold,
            ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_opt_in() {
        let mut settings = ManaSettings::default();
        settings.music_apps = "Spotify.exe, chrome.EXE ".into();
        assert!(!allowed(&settings, "Spotify.exe"));
        settings.music_enabled = true;
        assert!(allowed(&settings, "spotify.EXE"));
        assert!(allowed(&settings, "Chrome.exe"));
        for name in [
            "Discord.exe",
            "ffxiv_dx11.exe",
            "notspotify.exe",
            "chrome",
            "folder\\chrome.exe",
            "",
        ] {
            assert!(!allowed(&settings, name));
        }
        settings.music_apps.clear();
        assert!(!allowed(&settings, "Spotify.exe"));
    }
    #[test]
    fn reject_ambiguous_ownership_even_with_a_creator_pid() {
        let other = std::process::id() + 1;
        assert!(single_owner(0, other));
        // Cover every nonzero AUDCLNT success code, including mixed ownership.
        for code in 1..=0xffff {
            assert!(!single_owner(0x08890000 | code, other));
        }
        assert!(!single_owner(1, other));
        assert!(!single_owner(-1, other));
        assert!(!single_owner(0, 0));
        assert!(!single_owner(0, std::process::id()));
    }

    #[test]
    fn hard_exclusions_override_explicit_allowlist() {
        let names = [
            "FFXIV.exe",
            "ffxiv_DX11.exe",
            "Discord.exe",
            "DiscordPTB.exe",
            "DISCORDcanary.exe",
        ];
        let settings = ManaSettings {
            music_enabled: true,
            music_apps: names.join(","),
            ..Default::default()
        };
        for name in names {
            assert!(!allowed(&settings, name));
        }
    }

    #[test]
    fn threshold_boundary() {
        assert!(above_threshold(0.15, 15));
        for peak in [0.149, -1.0, 1.1, f32::NAN] {
            assert!(!above_threshold(peak, 15));
        }
        assert!(!above_threshold(0.0, 0));
        assert!(above_threshold(1.0, 100));
    }
    #[test]
    fn old_defaults_and_disk_round_trip() {
        let mut settings: ManaSettings = serde_json::from_str("{}").unwrap();
        assert!(!settings.music_enabled);
        assert_eq!(settings.music_threshold, 15);
        settings.music_enabled = true;
        settings.music_apps = "Spotify.exe".into();
        settings.music_threshold = 42;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        settings.save(&path).unwrap();
        let loaded = ManaSettings::load(&path);
        assert!(allowed(&loaded, "Spotify.exe"));
        assert_eq!(loaded.music_threshold, 42);
    }
}
