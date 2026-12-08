use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub const INSTALLED_MARKER_FILE: &str = ".installed";
pub const ENV_FILE_VAR: &str = "MANA_ENV_FILE";
pub const USER_DATA_DIR_VAR: &str = "MANA_USER_DATA_DIR";
pub const FORCE_REPO_LAYOUT_VAR: &str = "MANA_FORCE_REPO_LAYOUT";

#[derive(Debug, Clone)]
pub struct ManaPaths {
    pub root_dir: PathBuf,
    pub user_data_dir: PathBuf,
    pub config_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub logs_dir: PathBuf,
    pub is_installed: bool,
}

impl ManaPaths {
    /// Resolves Mana storage directories following OS conventions while preserving
    /// v1.0.0 Windows `%LOCALAPPDATA%\Mana` and dev repo-checkout layouts.
    pub fn resolve(root_dir: &Path) -> Self {
        let is_installed = is_installed_layout(root_dir, None);
        let default_user = default_user_data_root();
        let override_user = std::env::var(USER_DATA_DIR_VAR)
            .ok()
            .filter(|v| !v.trim().is_empty())
            .map(PathBuf::from);

        let user_data_dir = if let Some(ov) = override_user {
            ov
        } else if is_installed {
            default_user
        } else {
            root_dir.to_path_buf()
        };

        let config_dir = if is_installed {
            default_config_root().unwrap_or_else(|| user_data_dir.clone())
        } else {
            root_dir.join("node-bot")
        };

        let cache_dir = if is_installed {
            default_cache_root().unwrap_or_else(|| user_data_dir.join("cache"))
        } else {
            root_dir.join("node-bot").join("data").join("cache")
        };

        let logs_dir = if is_installed {
            default_logs_root(&user_data_dir)
        } else {
            root_dir.join("node-bot").join("data").join("logs")
        };

        Self {
            root_dir: root_dir.to_path_buf(),
            user_data_dir,
            config_dir,
            cache_dir,
            logs_dir,
            is_installed,
        }
    }

    pub fn env_file_path(&self) -> PathBuf {
        if let Ok(explicit) = std::env::var(ENV_FILE_VAR) {
            if !explicit.trim().is_empty() {
                return PathBuf::from(explicit);
            }
        }
        if self.is_installed || std::env::var(USER_DATA_DIR_VAR).map(|v| !v.trim().is_empty()).unwrap_or(false) {
            return self.user_data_dir.join("mana.env");
        }
        self.root_dir.join("node-bot").join(".env")
    }

    pub fn v2_settings_path(&self) -> PathBuf {
        if self.is_installed {
            self.user_data_dir.join("v2-settings.json")
        } else {
            default_user_data_root().join("v2-settings.json")
        }
    }

    pub fn v1_settings_path(&self) -> PathBuf {
        default_windows_or_os_v1_data_root().join("native-launcher-settings.json")
    }

    pub fn migration_state_dir(&self) -> PathBuf {
        self.v2_settings_path()
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| self.user_data_dir.clone())
    }

    pub fn user_avatars_dir(&self) -> PathBuf {
        if self.is_installed {
            self.user_data_dir.join("avatars")
        } else {
            default_user_data_root().join("avatars")
        }
    }

    pub fn repo_fallback_avatars_dir(&self) -> Option<PathBuf> {
        if self.is_installed {
            return None;
        }
        let candidate = self
            .root_dir
            .join("windows-native-launcher")
            .join("assets")
            .join("avatar")
            .join("model");
        if candidate.is_dir() {
            Some(candidate)
        } else {
            None
        }
    }

    pub fn active_avatars_dir(&self) -> PathBuf {
        let primary = self.user_avatars_dir();
        if self.is_installed {
            return primary;
        }
        let has_user_avatar = std::fs::read_dir(&primary)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .any(|e| e.path().is_dir() && !e.file_name().to_string_lossy().starts_with('.'));
        if has_user_avatar {
            primary
        } else {
            self.repo_fallback_avatars_dir().unwrap_or(primary)
        }
    }

    pub fn user_cubism_core_dir(&self) -> PathBuf {
        if self.is_installed {
            self.user_data_dir.join("native").join("cubism-core")
        } else {
            default_user_data_root().join("native").join("cubism-core")
        }
    }

    pub fn user_models_dir(&self) -> PathBuf {
        if self.is_installed {
            self.user_data_dir.join("models")
        } else {
            self.root_dir.join("tools")
        }
    }

    pub fn launcher_log_path(&self) -> PathBuf {
        self.logs_dir.join("launcher-errors.log")
    }

    pub fn backend_log_path(&self) -> PathBuf {
        self.logs_dir.join("backend.log")
    }

    pub fn node_executable_path(&self) -> String {
        if let Ok(explicit) = std::env::var("MANA_NODE_BIN") {
            let trimmed = explicit.trim();
            if !trimmed.is_empty() && Path::new(trimmed).is_file() {
                return trimmed.to_string();
            }
        }

        let bin_name = if cfg!(windows) { "node.exe" } else { "node" };
        let bundled: Vec<String> = [
            Path::new("resources").join("node_bin").join(bin_name),
            Path::new("node_bin").join(bin_name),
            Path::new("node-bin").join(bin_name),
        ]
        .into_iter()
        .map(|rel| self.root_dir.join(&rel))
        .filter(|p| p.is_file())
        .map(|p| p.to_string_lossy().to_string())
        .collect();

        if !self.is_installed {
            if probe_node_major("node").unwrap_or(0) >= 20 {
                return "node".to_string();
            }
            if let Some(modern) = bundled.iter().find(|p| probe_node_major(p).unwrap_or(0) >= 20) {
                return modern.clone();
            }
        } else {
            if let Some(modern) = bundled.iter().find(|p| probe_node_major(p).unwrap_or(0) >= 20) {
                return modern.clone();
            }
            if probe_node_major("node").unwrap_or(0) >= 20 {
                return "node".to_string();
            }
        }

        bundled.into_iter().next().unwrap_or_else(|| "node".to_string())
    }

    pub fn node_bot_dir(&self) -> PathBuf {
        for candidate in [
            self.root_dir.join("node-bot"),
            self.root_dir.join("resources").join("node-bot"),
        ] {
            if candidate.join("server.js").is_file() {
                return candidate;
            }
        }
        self.root_dir.join("node-bot")
    }

    /// Mirrors `ManaPaths.BuildBackendDataDirEnv` from v1.0.0 so all user
    /// memories, vector indexes, presets, auth, and projects stay cleanly separated
    /// from read-only application binaries.
    pub fn build_backend_data_dir_env(&self) -> HashMap<String, String> {
        let data_root = self.user_data_dir.join("node-bot-data");
        let mut map = HashMap::new();
        let insert = |m: &mut HashMap<String, String>, k: &str, p: PathBuf| {
            m.insert(k.to_string(), p.to_string_lossy().to_string());
        };
        insert(&mut map, "MANA_ACP_MEMORY_DIR", data_root.join("acp-memory"));
        insert(&mut map, "MANA_PRESETS_DIR", data_root.join("presets"));
        insert(&mut map, "MANA_AUTH_DIR", data_root.clone());
        insert(&mut map, "MOBILE_MEMORY_DIR", data_root.join("mobile-memory"));
        insert(&mut map, "MANA_JOB_APPLICATIONS_DIR", data_root.join("job-applications"));
        insert(&mut map, "MANA_MOBILE_DEVICES_DIR", data_root.clone());
        insert(&mut map, "MANA_PENDING_WRITES_DIR", data_root.join("pending_writes"));
        insert(&mut map, "MANA_TALK_BUDGET_DIR", data_root.clone());
        insert(&mut map, "MANA_PLUGIN_SETTINGS_DIR", data_root.clone());
        insert(&mut map, "MANA_PROJECTS_DIR", data_root.join("projects"));
        insert(&mut map, "MANA_MODEL_SETTINGS_DIR", data_root.clone());
        insert(&mut map, "MANA_USER_DATA_DIR", self.user_data_dir.clone());
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            // macOS bundles and system-installed Linux resources can be read-only.
            // Keep mutable backend state in the user's data directory.
            insert(&mut map, "MANA_SKILLS_DIR", data_root.join("skills"));
            insert(&mut map, "MANA_SNAPSHOTS_DIR", data_root.join("snapshots"));
            insert(&mut map, "MANA_UPLOAD_TMP_DIR", data_root.join("tmp"));
            insert(
                &mut map,
                "SCREEN_OCR_CACHE_PATH",
                data_root.join("tmp").join("tesseract"),
            );
        }
        map
    }
}

pub fn is_installed_layout(root_dir: &Path, force_repo_env: Option<&str>) -> bool {
    let forced = force_repo_env
        .map(|s| s.to_string())
        .or_else(|| std::env::var(FORCE_REPO_LAYOUT_VAR).ok());
    if forced.as_deref() == Some("1") {
        return false;
    }
    if root_dir.join(INSTALLED_MARKER_FILE).is_file() {
        return true;
    }
    !root_dir.join(".git").is_dir()
}

pub fn default_user_data_root() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        dirs::data_local_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("Mana")
    }
    #[cfg(target_os = "macos")]
    {
        dirs::data_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("Mana")
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        dirs::data_local_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("mana")
    }
}

fn default_windows_or_os_v1_data_root() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Mana")
}

fn default_config_root() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        dirs::data_local_dir().map(|d| d.join("Mana"))
    }
    #[cfg(target_os = "macos")]
    {
        dirs::data_dir().map(|d| d.join("Mana"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        dirs::config_dir().map(|d| d.join("mana"))
    }
}

fn default_cache_root() -> Option<PathBuf> {
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        dirs::cache_dir().map(|d| d.join("mana"))
    }
    #[cfg(not(all(unix, not(target_os = "macos"))))]
    {
        dirs::cache_dir().map(|d| d.join("Mana"))
    }
}

fn default_logs_root(user_data_dir: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = dirs::home_dir() {
            return home.join("Library").join("Logs").join("Mana");
        }
    }
    user_data_dir.join("logs")
}

#[cfg(any(target_os = "macos", test))]
fn macos_bundle_resources(exe: &Path) -> Option<PathBuf> {
    let bin_dir = exe.parent()?;
    let contents = bin_dir.parent()?;
    if bin_dir.file_name()? != "MacOS"
        || contents.file_name()? != "Contents"
        || contents.parent()?.extension()? != "app"
    {
        return None;
    }
    let resources = contents.join("Resources");
    (resources.join(INSTALLED_MARKER_FILE).is_file()
        && resources.join("node-bot").join("server.js").is_file())
        .then_some(resources)
}

#[cfg(any(target_os = "linux", test))]
fn linux_bundle_resources(exe: &Path) -> Option<PathBuf> {
    let bin_dir = exe.parent()?;
    if bin_dir.file_name()? != "bin" {
        return None;
    }
    // Tauri's Debian bundle puts the executable in usr/bin and the resources
    // in usr/lib/<productName>, including when extracted outside the system.
    let resources = bin_dir.parent()?.join("lib").join("Mana");
    (resources.join(INSTALLED_MARKER_FILE).is_file()
        && resources.join("node-bot").join("server.js").is_file())
        .then_some(resources)
}

/// Finds the packaged resource root or walks up to a dev checkout or portable root.
pub fn discover_root_directory() -> PathBuf {
    if let Ok(explicit) = std::env::var("MANA_ROOT_DIR") {
        let p = PathBuf::from(explicit);
        if p.exists() {
            return p;
        }
    }

    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        #[cfg(target_os = "macos")]
        if let Some(resources) = macos_bundle_resources(&exe) {
            return resources;
        }
        #[cfg(target_os = "linux")]
        if let Some(resources) = linux_bundle_resources(&exe) {
            return resources;
        }
        if let Some(dir) = exe.parent() {
            candidates.push(dir.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd);
    }

    for start in candidates {
        let mut cur: Option<&Path> = Some(start.as_path());
        while let Some(dir) = cur {
            if dir.join(INSTALLED_MARKER_FILE).is_file()
                || dir.join("node-bot").join("server.js").is_file()
                || dir.join("resources").join("node-bot").join("server.js").is_file()
            {
                return dir.to_path_buf();
            }
            cur = dir.parent();
        }
    }

    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

pub fn parse_node_major(version_stdout: &str) -> Option<u32> {
    let trimmed = version_stdout.trim().trim_start_matches(['v', 'V']);
    trimmed.split('.').next()?.parse::<u32>().ok()
}

fn probe_node_major(bin: &str) -> Option<u32> {
    let mut cmd = std::process::Command::new(bin);
    cmd.arg("--version");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    parse_node_major(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn repo_checkout_layout_uses_repo_paths() {
        let tmp = TempDir::new().unwrap();
        std::fs::create_dir_all(tmp.path().join(".git")).unwrap();
        let installed = is_installed_layout(tmp.path(), Some("0"));
        assert!(!installed);

        let paths = ManaPaths::resolve(tmp.path());
        if std::env::var(USER_DATA_DIR_VAR).is_err() {
            assert_eq!(paths.env_file_path(), tmp.path().join("node-bot").join(".env"));
            assert_eq!(paths.user_models_dir(), tmp.path().join("tools"));
        }
    }

    #[test]
    fn installed_marker_switches_to_user_data_dir_and_builds_env() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(tmp.path().join(INSTALLED_MARKER_FILE), "2.0.0").unwrap();
        assert!(is_installed_layout(tmp.path(), Some("0")));

        let mut paths = ManaPaths::resolve(tmp.path());
        paths.is_installed = true;
        paths.user_data_dir = tmp.path().join("user-state");
        let env = paths.build_backend_data_dir_env();
        assert_eq!(
            env.get("MANA_ACP_MEMORY_DIR").unwrap(),
            &paths.user_data_dir.join("node-bot-data").join("acp-memory").to_string_lossy().to_string()
        );
        assert_eq!(
            env.get("MANA_USER_DATA_DIR").unwrap(),
            &paths.user_data_dir.to_string_lossy().to_string()
        );
    }

    #[test]
    fn parses_node_major_versions() {
        assert_eq!(parse_node_major("v22.23.4\n"), Some(22));
        assert_eq!(parse_node_major("v18.18.0"), Some(18));
        assert_eq!(parse_node_major("invalid"), None);
    }

    #[test]
    fn macos_bundle_root_is_the_marked_resources_with_the_backend() {
        let tmp = TempDir::new().unwrap();
        let app = tmp.path().join("Mana.app").join("Contents");
        let resources = app.join("Resources");
        let backend = resources.join("node-bot");
        let exe = app.join("MacOS").join("mana-desktop");
        std::fs::create_dir_all(&backend).unwrap();
        std::fs::write(resources.join(INSTALLED_MARKER_FILE), "2.0.0").unwrap();
        assert_eq!(macos_bundle_resources(&exe), None);
        std::fs::write(backend.join("server.js"), "").unwrap();
        assert_eq!(macos_bundle_resources(&exe), Some(resources));
        assert_eq!(macos_bundle_resources(&app.join("mana-desktop")), None);
    }

    #[test]
    fn linux_bundle_root_is_the_marked_sibling_lib_directory() {
        let tmp = TempDir::new().unwrap();
        let usr = tmp.path().join("usr");
        let exe = usr.join("bin/mana-desktop");
        let resources = usr.join("lib/Mana");
        let backend = resources.join("node-bot");
        std::fs::create_dir_all(&backend).unwrap();
        std::fs::write(backend.join("server.js"), "").unwrap();
        assert_eq!(linux_bundle_resources(&exe), None);
        std::fs::write(resources.join(INSTALLED_MARKER_FILE), "2.0.0").unwrap();
        assert_eq!(linux_bundle_resources(&exe), Some(resources));
        assert_eq!(linux_bundle_resources(&usr.join("mana-desktop")), None);
    }
}
