use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn build_menu(
    app: &AppHandle,
    muted: bool,
    deafened: bool,
    enabled: bool,
) -> tauri::Result<Menu<tauri::Wry>> {
    let show = MenuItem::with_id(app, "show", "Открыть", true, None::<&str>)?;
    let mute = CheckMenuItem::with_id(app, "toggle-mute", "Микрофон", enabled, muted, None::<&str>)?;
    let deafen =
        CheckMenuItem::with_id(app, "toggle-deafen", "Звук", enabled, deafened, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
    Menu::with_items(app, &[&show, &mute, &deafen, &sep, &quit])
}

fn tooltip(unread: u32) -> String {
    if unread > 0 {
        format!("LanVoice — непрочитанных: {unread}")
    } else {
        "LanVoice".to_string()
    }
}

/// Sync the tray menu checks / enabled state and the tooltip (unread
/// count) from the frontend. Mute/deafen state lives in the frontend;
/// clicking the tray items emits `tray-toggle`, and the resulting state
/// change comes back through this command.
#[tauri::command]
pub fn set_tray_state(
    app: AppHandle,
    muted: bool,
    deafened: bool,
    enabled: bool,
    unread: u32,
) -> Result<(), String> {
    let Some(tray) = app.tray_by_id("main") else {
        return Ok(());
    };
    let menu = build_menu(&app, muted, deafened, enabled).map_err(|e| e.to_string())?;
    tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
    tray.set_tooltip(Some(tooltip(unread)))
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn init(app: &tauri::App) -> tauri::Result<()> {
    let menu = build_menu(app.handle(), false, false, false)?;
    let mut builder = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .tooltip("LanVoice")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "toggle-mute" => {
                let _ = app.emit("tray-toggle", "mute");
            }
            "toggle-deafen" => {
                let _ = app.emit("tray-toggle", "deafen");
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}
