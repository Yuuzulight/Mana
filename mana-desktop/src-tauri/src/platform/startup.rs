use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

pub fn build_system_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_chat = MenuItem::with_id(app, "show_chat", "Open Mana Chat", true, None::<&str>)?;
    let toggle_companion =
        MenuItem::with_id(app, "toggle_companion", "Show / Hide Companion", true, None::<&str>)?;
    let toggle_click_through = MenuItem::with_id(
        app,
        "toggle_click_through",
        "Toggle Companion Click-Through",
        true,
        None::<&str>,
    )?;
    let quick_entry =
        MenuItem::with_id(app, "quick_entry", "Quick Entry...", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let setup_wizard =
        MenuItem::with_id(app, "setup_wizard", "Setup Wizard...", true, None::<&str>)?;
    let doctor = MenuItem::with_id(app, "open_doctor", "Doctor & Diagnostics", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "open_settings", "Settings", true, None::<&str>)?;
    let check_updates =
        MenuItem::with_id(app, "check_updates", "Check for Updates", true, None::<&str>)?;
    let restart_backend =
        MenuItem::with_id(app, "restart_backend", "Restart Local Backend", true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit_mana", "Exit Mana", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &show_chat,
            &toggle_companion,
            &toggle_click_through,
            &quick_entry,
            &sep1,
            &setup_wizard,
            &doctor,
            &settings,
            &check_updates,
            &restart_backend,
            &sep2,
            &quit,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id("mana-tray")
        .menu(&menu)
        .tooltip("Mana — Local-First AI Companion")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            match id {
                "show_chat" => focus_main_window(app),
                "toggle_companion" => {
                    if let Some(win) = app.get_webview_window("companion") {
                        let visible = win.is_visible().unwrap_or(false);
                        if visible {
                            #[cfg(windows)]
                            crate::presence::hide(win.app_handle());
                            #[cfg(not(windows))]
                            let _ = win.hide();
                        } else {
                            let state = app.state::<crate::AppState>();
                            let enabled = state.settings.lock().unwrap().has_companion_layer();
                            if !enabled || crate::show_companion(&win).is_err() {
                                return;
                            }
                        }
                        let _ = app.emit("tray-action", serde_json::json!({ "action": "companion_toggled", "visible": !visible }));
                    }
                }
                "toggle_click_through" => {
                    let _ = app.emit("tray-action", serde_json::json!({ "action": "toggle_click_through" }));
                }
                "quick_entry" => {
                    if let Some(win) = app.get_webview_window("quick-entry") {
                        let _ = win.show();
                        let _ = win.set_focus();
                    }
                }
                "setup_wizard" | "open_doctor" | "open_settings" | "check_updates" | "restart_backend" => {
                    focus_main_window(app);
                    let _ = app.emit("tray-action", serde_json::json!({ "action": id }));
                }
                "quit_mana" => {
                    let _ = app.emit("tray-action", serde_json::json!({ "action": "quit" }));
                    app.exit(0);
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                focus_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

pub fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}
