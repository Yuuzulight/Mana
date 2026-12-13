use crate::platform::paths::ManaPaths;
use crate::platform::process::{terminate_process_tree, ManagedChildGuard};
use crate::settings::ManaSettings;
use chrono::Utc;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

/// Origins the Tauri webview loads from: Windows serves http(s)://tauri.localhost,
/// macOS/Linux tauri://localhost, and `tauri dev` the vite server.
const DESKTOP_ORIGINS: &str = if cfg!(debug_assertions) {
    "http://tauri.localhost,https://tauri.localhost,tauri://localhost,http://localhost:1420"
} else {
    "http://tauri.localhost,https://tauri.localhost,tauri://localhost"
};
use tauri::{AppHandle, Emitter};

const MAX_LOG_LINES: usize = 500;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceRowStatus {
    pub key: String,
    pub label: String,
    pub status: String, // "starting" | "ready" | "unavailable" | "external" | "stopped"
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackendConnectionInfo {
    pub base_url: String,
    pub launcher_key: String,
    pub is_local: bool,
}

pub struct ServiceManager {
    pub paths: ManaPaths,
    pub launcher_key: String,
    backend_base_url: Mutex<String>,
    backend_child: Mutex<Option<Child>>,
    _job_guard: Mutex<Option<ManagedChildGuard>>,
    logs: Arc<Mutex<VecDeque<String>>>,
    statuses: Arc<Mutex<Vec<ServiceRowStatus>>>,
    shutting_down: Mutex<bool>,
}

impl ServiceManager {
    pub fn new(paths: ManaPaths, settings: &ManaSettings) -> Self {
        let mut key_bytes = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut key_bytes);
        let launcher_key = hex::encode(key_bytes);

        let initial_statuses = vec![
            ServiceRowStatus {
                key: "backend".to_string(),
                label: "Local AI Backend (node-bot)".to_string(),
                status: "starting".to_string(),
                detail: None,
            },
            ServiceRowStatus {
                key: "embedder".to_string(),
                label: "Memory & Vector Search".to_string(),
                status: "starting".to_string(),
                detail: None,
            },
        ];

        Self {
            paths,
            launcher_key,
            backend_base_url: Mutex::new(settings.backend_base_url.clone()),
            backend_child: Mutex::new(None),
            _job_guard: Mutex::new(None),
            logs: Arc::new(Mutex::new(VecDeque::with_capacity(MAX_LOG_LINES))),
            statuses: Arc::new(Mutex::new(initial_statuses)),
            shutting_down: Mutex::new(false),
        }
    }

    pub fn connection_info(&self) -> BackendConnectionInfo {
        let base_url = self.backend_base_url.lock().unwrap().clone();
        let is_local = is_loopback_url(&base_url);
        BackendConnectionInfo {
            base_url,
            launcher_key: self.launcher_key.clone(),
            is_local,
        }
    }

    pub fn get_logs(&self) -> Vec<String> {
        self.logs.lock().unwrap().iter().cloned().collect()
    }

    pub fn get_statuses(&self) -> Vec<ServiceRowStatus> {
        self.statuses.lock().unwrap().clone()
    }

    pub fn push_log(&self, line: String, app: Option<&AppHandle>) {
        let stamped = format!("[{}] {}", Utc::now().format("%H:%M:%S"), line);
        {
            let mut buf = self.logs.lock().unwrap();
            if buf.len() >= MAX_LOG_LINES {
                buf.pop_front();
            }
            buf.push_back(stamped.clone());
        }
        if let Some(handle) = app {
            let _ = handle.emit("backend-log", stamped);
        }
    }

    fn set_status(&self, key: &str, status: &str, detail: Option<String>, app: Option<&AppHandle>) {
        {
            let mut list = self.statuses.lock().unwrap();
            if let Some(row) = list.iter_mut().find(|r| r.key == key) {
                row.status = status.to_string();
                row.detail = detail;
            }
        }
        if let Some(handle) = app {
            let _ = handle.emit("service-status", self.get_statuses());
        }
    }

    pub async fn start_all(self: &Arc<Self>, app: AppHandle, settings: ManaSettings) {
        let base_url = settings.backend_base_url.trim_end_matches('/').to_string();
        *self.backend_base_url.lock().unwrap() = base_url.clone();
        let health_url = format!("{base_url}/health");

        if check_health(&health_url).await {
            self.push_log(format!("Backend already running at {base_url}"), Some(&app));
            self.set_status("backend", "external", Some("Connected to existing local backend".to_string()), Some(&app));
            self.set_status("embedder", "ready", None, Some(&app));
            return;
        }

        if !is_loopback_url(&base_url) {
            self.push_log(format!("Remote backend {base_url} is unreachable"), Some(&app));
            self.set_status("backend", "unavailable", Some("Remote backend unreachable".to_string()), Some(&app));
            self.set_status("embedder", "unavailable", None, Some(&app));
            return;
        }

        if let Err(e) = self.spawn_node_bot(&app, &settings) {
            self.push_log(format!("Failed to spawn node-bot: {e}"), Some(&app));
            self.set_status("backend", "unavailable", Some(e), Some(&app));
            self.set_status("embedder", "unavailable", None, Some(&app));
            return;
        }

        // Poll /health for up to 35 seconds
        let mut ready = false;
        for _ in 0..70 {
            if *self.shutting_down.lock().unwrap() {
                return;
            }
            if check_health(&health_url).await {
                ready = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }

        if ready {
            self.push_log("node-bot backend healthy and ready.".to_string(), Some(&app));
            self.set_status("backend", "ready", None, Some(&app));
            self.set_status("embedder", "ready", None, Some(&app));
        } else {
            self.push_log("Timed out waiting for node-bot /health".to_string(), Some(&app));
            self.set_status("backend", "unavailable", Some("Health check timed out".to_string()), Some(&app));
            self.set_status("embedder", "unavailable", None, Some(&app));
        }
    }

    pub async fn restart_backend(self: &Arc<Self>, app: AppHandle, settings: ManaSettings) {
        self.stop_all();
        self.set_status("backend", "starting", None, Some(&app));
        self.set_status("embedder", "starting", None, Some(&app));
        self.start_all(app, settings).await;
    }

    fn spawn_node_bot(self: &Arc<Self>, app: &AppHandle, settings: &ManaSettings) -> Result<(), String> {
        let node_bot_dir = self.paths.node_bot_dir();
        let server_js = node_bot_dir.join("server.js");
        if !server_js.is_file() {
            return Err(format!("node-bot/server.js not found at {}", server_js.display()));
        }

        let node_bin = self.paths.node_executable_path();
        let mut cmd = Command::new(&node_bin);
        cmd.arg("server.js")
            .current_dir(&node_bot_dir)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("MANA_LAUNCHER_KEY", &self.launcher_key)
            .env("MANA_ENV_FILE", self.paths.env_file_path())
            .env("MANA_LOCAL_ONLY", if settings.local_only { "1" } else { "0" })
            .env("MANA_CHECK_INS", if settings.no_check_ins { "0" } else { "1" })
            // The webview's own origins, so the backend accepts its POSTs and WebSockets.
            .env("MANA_DESKTOP_ORIGINS", DESKTOP_ORIGINS);

        if let Some(backend) = &settings.inference_backend_override {
            cmd.env("MANA_INFERENCE_BACKEND", backend);
        }
        if let Some(ngl) = settings.gpu_layers_override {
            cmd.env("LLAMA_NGL", ngl.to_string());
        }

        if self.paths.is_installed {
            for (k, v) in self.paths.build_backend_data_dir_env() {
                cmd.env(k, v);
            }
        }

        #[cfg(target_os = "macos")]
        {
            if self.paths.is_installed {
                cmd.env("MANA_BACKEND_TOOLS_DIR", self.paths.backend_tools_dir());
            }
            let whisper_bundle = self.paths.root_dir.join("whisper-bundle");
            if whisper_bundle.join("manifest.json").is_file() {
                cmd.env("MANA_WHISPER_BUNDLE_DIR", whisper_bundle);
            }
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }

        let mut child = cmd.spawn().map_err(|e| format!("Failed to start {node_bin}: {e}"))?;
        let guard = ManagedChildGuard::attach(&child);
        *self._job_guard.lock().unwrap() = guard;

        if let Some(stdout) = child.stdout.take() {
            let mgr = Arc::clone(self);
            let app_clone = app.clone();
            std::thread::spawn(move || {
                let reader = BufReader::new(stdout);
                for line in reader.lines().map_while(Result::ok) {
                    mgr.push_log(line, Some(&app_clone));
                }
            });
        }
        if let Some(stderr) = child.stderr.take() {
            let mgr = Arc::clone(self);
            let app_clone = app.clone();
            std::thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    mgr.push_log(format!("[err] {line}"), Some(&app_clone));
                }
            });
        }

        *self.backend_child.lock().unwrap() = Some(child);
        self.push_log(format!("Spawned node-bot via {node_bin}"), Some(app));
        Ok(())
    }

    pub fn stop_all(&self) {
        *self.shutting_down.lock().unwrap() = true;
        if let Some(mut child) = self.backend_child.lock().unwrap().take() {
            terminate_process_tree(&mut child);
        }
        *self._job_guard.lock().unwrap() = None;
        *self.shutting_down.lock().unwrap() = false;
    }
}

impl Drop for ServiceManager {
    fn drop(&mut self) {
        self.stop_all();
    }
}

async fn check_health(url: &str) -> bool {
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(1200))
        .build()
    {
        Ok(c) => c,
        Err(_) => return false,
    };
    client
        .get(url)
        .send()
        .await
        .map(|r| r.status().is_success())
        .unwrap_or(false)
}

pub fn is_loopback_url(raw: &str) -> bool {
    match url::Url::parse(raw) {
        Ok(u) => matches!(
            u.host_str(),
            Some("127.0.0.1") | Some("localhost") | Some("::1") | Some("[::1]")
        ),
        Err(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_detection_and_launcher_key_length() {
        assert!(is_loopback_url("http://127.0.0.1:5005"));
        assert!(is_loopback_url("http://localhost:5005"));
        assert!(!is_loopback_url("https://mana.example.com:5005"));

        let mgr = ServiceManager::new(
            ManaPaths::resolve(std::path::Path::new(".")),
            &ManaSettings::default(),
        );
        assert_eq!(mgr.launcher_key.len(), 64);
    }
}
