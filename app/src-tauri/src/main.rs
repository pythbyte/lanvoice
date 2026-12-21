#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod debugkey;
mod files;
mod fonts;
mod invite;
mod mouse;
mod overlay;
mod net;
mod rtc_ports;
mod state;
mod tls;
mod tray;
mod youtube;

use tauri::{Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

fn main() {
    let launch_code = invite::code_from_args(std::env::args());
    let app_state = state::AppState::default();
    if let Some(code) = &launch_code {
        app_state.set_pending_invite(code.clone());
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(code) = invite::code_from_args(args.into_iter()) {
                invite::deliver(app, code);
            } else {
                invite::show_main_window(app);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .manage(app_state)
        .setup(|app| {
            rtc_ports::create_windows(app)?;
            invite::register_scheme();
            tray::init(app)?;
            let handle = app.handle().clone();
            mouse::start(Box::new(move |event| {
                let _ = handle.emit_to("main", "mouse-button", event);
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
                let labels = window
                    .app_handle()
                    .state::<state::AppState>()
                    .tray_labels
                    .lock()
                    .ok()
                    .and_then(|stored| stored.clone())
                    .unwrap_or_default();
                let _ = window
                    .app_handle()
                    .notification()
                    .builder()
                    .title(labels.notice_title)
                    .body(labels.notice_body)
                    .show();
            }
        })
        .invoke_handler(tauri::generate_handler![
            rtc_ports::rtc_port_settings,
            rtc_ports::set_rtc_port_range,
            net::local_ip,
            net::local_ips,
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
            files::clear_chat_image_cache,
            files::prune_chat_image_cache,
            fonts::list_fonts,
            tray::set_tray_state,
            tray::set_tray_icon_color,
            invite::take_pending_invite,
            overlay::overlay_apply,
            overlay::overlay_resize,
            mouse::set_mouse_hook,
            youtube::yt_search,
            youtube::yt_resolve,
            youtube::yt_audio_url,
            youtube::yt_warmup,
            debugkey::debug_key_present
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
