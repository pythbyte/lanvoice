#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod files;
mod invite;
mod mouse;
mod overlay;
mod net;
mod single_instance;
mod state;
mod tls;
mod tray;
mod youtube;

use tauri::{Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

fn main() {
    // A `lanvoice://join/<code>` launch (browser invite link) carries the
    // room code in argv — capture it before either path below consumes it.
    let launch_code = invite::code_from_args(std::env::args());
    // One running instance only: a second launch just raises the existing
    // window (see single_instance.rs) instead of opening a rival process.
    // A deep-link launch additionally forwards its code to that instance.
    if !single_instance::is_first_instance() {
        if let Some(code) = &launch_code {
            invite::send_to_existing(code);
        }
        single_instance::focus_existing();
        return;
    }
    let app_state = state::AppState::default();
    if let Some(code) = &launch_code {
        app_state.set_pending_invite(code.clone());
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .manage(app_state)
        .setup(|app| {
            // Own the `lanvoice://` scheme (per-user registry, no installer
            // needed) and listen for codes forwarded by later launches.
            invite::register_scheme();
            invite::start_pipe_server(app.handle().clone());
            tray::init(app)?;
            let handle = app.handle().clone();
            mouse::start(Box::new(move |event| {
                let _ = handle.emit("mouse-button", event);
            }));
            Ok(())
        })
        .on_window_event(|window, event| {
            // Only the main window hides to the tray on close; the overlay
            // window has no close affordance and must never take the app
            // with it (or spawn the tray notification).
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                // Closing the window only hides it to the tray; tell the
                // user the app keeps running in the background.
                let _ = window
                    .app_handle()
                    .notification()
                    .builder()
                    .title("LanVoice в трее")
                    .body("Приложение продолжает работать в фоновом режиме")
                    .show();
            }
        })
        .invoke_handler(tauri::generate_handler![
            net::local_ip,
            net::scan_lan,
            net::host_start,
            net::host_stop,
            net::connect,
            net::send,
            net::disconnect,
            files::share_file,
            files::share_file_p2p,
            files::p2p_share_size,
            files::p2p_read_share,
            files::p2p_begin_part,
            files::p2p_write_part,
            files::p2p_finish_part,
            files::revoke_file,
            files::download_file,
            files::pause_download,
            files::cancel_download,
            files::default_download_dir,
            files::set_download_dir,
            files::reveal_file,
            files::save_pasted_image,
            files::cache_chat_image,
            tray::set_tray_state,
            tray::set_tray_icon_color,
            invite::take_pending_invite,
            overlay::overlay_apply,
            overlay::overlay_resize,
            youtube::yt_search,
            youtube::yt_resolve,
            youtube::yt_audio_url,
            youtube::yt_warmup
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
