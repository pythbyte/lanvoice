#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod files;
mod mouse;
mod net;
mod state;
mod tls;
mod tray;

use tauri::Emitter;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(state::AppState::default())
        .setup(|app| {
            tray::init(app)?;
            let handle = app.handle().clone();
            mouse::start(Box::new(move |event| {
                let _ = handle.emit("mouse-button", event);
            }));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            net::local_ip,
            net::host_start,
            net::host_stop,
            net::connect,
            net::send,
            net::disconnect,
            files::share_file,
            files::revoke_file,
            files::download_file,
            files::reveal_file
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
