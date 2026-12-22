#[cfg(windows)]
mod presence;
pub mod commands;
mod reactivity;
pub mod hardware;
pub mod live2d;
pub mod migration;
mod packs;
pub mod platform;
pub mod services;
pub mod settings;
pub mod voice;

use commands::AppState;
use live2d::importer::resolve_scoped_avatar_asset;
use platform::desktop_guard::DesktopInputGuard;
use platform::paths::{discover_root_directory, ManaPaths};
use platform::startup::{build_system_tray, focus_main_window};
use services::ServiceManager;
use settings::ManaSettings;
use std::sync::{Arc, Mutex};
use tauri::{http::Response, Manager, WindowEvent};

fn show_companion(win: &tauri::WebviewWindow) -> tauri::Result<()> {
    #[cfg(windows)]
    return presence::show(win);
    #[cfg(not(windows))]
    win.show()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let root_dir = discover_root_directory();
    let paths = ManaPaths::resolve(&root_dir);
    let v2_settings_path = paths.v2_settings_path();
    let v1_settings_path = paths.v1_settings_path();
    if !v2_settings_path.is_file() && v1_settings_path.is_file() {
        let mig = migration::run_v1_to_v2_migration(
            &paths.migration_state_dir(),
            &v1_settings_path,
            &v2_settings_path,
        );
        if !mig.success {
            eprintln!("[mana-desktop] auto v1->v2 migration warning: {:?}", mig.error);
        }
    }
    let settings = ManaSettings::load(&v2_settings_path);
    let services = Arc::new(ServiceManager::new(paths.clone(), &settings));

    let avatars_root = paths.user_avatars_dir();
    let fallback_avatars_root = paths.repo_fallback_avatars_dir();
    let cubism_root = paths.user_cubism_core_dir();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            focus_main_window(app);
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_uri_scheme_protocol("mana-avatar", move |_ctx, request| {
            let path = request.uri().path();
            let resolved = resolve_scoped_avatar_asset(path, &avatars_root, &cubism_root).or_else(|| {
                fallback_avatars_root
                    .as_ref()
                    .and_then(|fb| resolve_scoped_avatar_asset(path, fb, &cubism_root))
            });
            if let Some(resolved) = resolved {
                if let Ok(bytes) = std::fs::read(&resolved) {
                    let mime = guess_mime(&resolved);
                    return Response::builder()
                        .status(200)
                        .header("Content-Type", mime)
                        .header("Access-Control-Allow-Origin", "*")
                        .body(bytes)
                        .unwrap();
                }
            }
            Response::builder().status(404).body(Vec::new()).unwrap()
        })
        .manage(AppState {
            paths,
            settings: Mutex::new(settings.clone()),
            services: Arc::clone(&services),
            desktop_guard: DesktopInputGuard::new(),
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            if let Err(e) = build_system_tray(&handle) {
                eprintln!("[mana-desktop] tray init warning: {e}");
            }

            #[cfg(windows)]
            presence::start(handle.clone());
            let svc = Arc::clone(&services);
            let startup_settings = settings.clone();
            tauri::async_runtime::spawn(async move {
                svc.start_all(handle, startup_settings).await;
            });

            if (settings.show_avatar || settings.show_hud_rings || settings.rings_only) && !settings.avatar_hides_with_chat {
                if let Some(comp) = app.get_webview_window("companion") {
                    let _ = crate::show_companion(&comp);
                }
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let label = window.label();
                if matches!(label, "main" | "companion" | "captions" | "quick-entry" | "artifact-viewer") {
                    api.prevent_close();
                    #[cfg(windows)]
                    if label == "companion" {
                        presence::hide(window.app_handle());
                        return;
                    }
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_backend_connection,
            commands::get_service_status,
            commands::get_backend_logs,
            commands::restart_backend,
            commands::get_platform_info,
            commands::get_hardware_profile,
            commands::validate_gguf_model,
            commands::scan_local_ggufs,
            commands::get_settings,
            reactivity::sample_presence,
            commands::save_settings,
            commands::get_audio_devices,
            packs::content_packs,
            packs::pack_audio,
            commands::get_live2d_status_cmd,
            commands::import_avatar_zip_cmd,
            commands::import_cubism_core_cmd,
            commands::get_migration_status_cmd,
            commands::run_v1_migration_cmd,
            commands::export_portable_backup_cmd,
            commands::restore_portable_backup_cmd,
            commands::companion_region_snapshot,
            commands::set_companion_visible,
            commands::set_companion_click_through,
            commands::open_quick_entry,
            commands::open_artifact_viewer,
            commands::open_user_folder,
            commands::emit_companion_state,
            commands::emit_lip_sync,
            commands::set_desktop_control_guard,
            commands::check_for_updates_cmd,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Mana desktop application");
}

fn guess_mime(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase().as_str() {
        "js" => "application/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "moc3" => "application/octet-stream",
        _ => "application/octet-stream",
    }
}
