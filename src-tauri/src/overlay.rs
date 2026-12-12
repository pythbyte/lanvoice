//! Always-on-top participants overlay (second WebView window, label
//! `overlay`, declared hidden in tauri.conf.json).
//!
//! Why Rust-side commands instead of the JS Window API: window operations
//! from JS are ACL-gated per window label, while these commands run in the
//! app process unconditionally (same pattern as the tray commands). It also
//! lets us show the window without activating it on Windows
//! (`SW_SHOWNOACTIVATE`) so popping the overlay over a borderless-fullscreen
//! game does not steal focus / alt-tab the game — and hide it symmetrically
//! with a raw `SW_HIDE` (see `hide_window` for why tao's diff-based
//! visibility would otherwise leave it stuck on screen).
//!
//! Limitation (Windows reality): `WS_EX_TOPMOST` wins over windowed and
//! borderless ("fullscreen windowed") apps, but nothing external can draw
//! over an *exclusive* fullscreen surface — that needs in-game injection
//! (DirectX/Vulkan hooks), which is deliberately out of scope here.

use tauri::{AppHandle, LogicalSize, Manager, Monitor, PhysicalPosition, WebviewWindow};

const LABEL: &str = "overlay";
/// Logical px gap between the overlay and the work-area edges.
const MARGIN: f64 = 12.0;

fn window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window(LABEL)
        .ok_or_else(|| "overlay window not found".to_string())
}

fn monitor(win: &WebviewWindow) -> Result<Monitor, String> {
    // Prefer the monitor the overlay currently sits on (it may have been
    // dragged to a secondary display in interactive mode — its scale factor
    // feeds the size math); a hidden, never-shown window falls back to the
    // primary monitor, where it anchors by default.
    match win.current_monitor() {
        Ok(Some(m)) => Ok(m),
        _ => match win.primary_monitor() {
            Ok(Some(m)) => Ok(m),
            _ => Err("no monitor".to_string()),
        },
    }
}

/// Physical top-left for `corner` inside the monitor work area (so the
/// overlay never covers the taskbar), for a `w`×`h` physical-size window.
fn corner_xy(mon: &Monitor, w: f64, h: f64, corner: &str) -> (i32, i32) {
    let area = mon.work_area();
    let margin = (MARGIN * mon.scale_factor()) as i32;
    let x0 = area.position.x;
    let y0 = area.position.y;
    let x1 = x0 + area.size.width as i32;
    let y1 = y0 + area.size.height as i32;
    let (w, h) = (w as i32, h as i32);
    match corner {
        "top-right" => (x1 - w - margin, y0 + margin),
        "bottom-left" => (x0 + margin, y1 - h - margin),
        "bottom-right" => (x1 - w - margin, y1 - h - margin),
        _ => (x0 + margin, y0 + margin),
    }
}

const OVERLAY_MIN_WIDTH: u32 = 64;
/// Must not exceed the smallest height core/overlay.ts computes
/// (`overlayWindowHeight`): PAD 18 + one ROW_H 30 = 48 for a single
/// participant in click-through mode. The former shared 64 minimum
/// clamped that case up to 64, and the spare 16px pooled below the
/// list (flex-start), making the bottom padding larger than the top.
const OVERLAY_MIN_HEIGHT: u32 = 48;
const OVERLAY_MAX: u32 = 1600;

/// Show without activating (Windows): the game keeps keyboard/mouse focus.
#[cfg(windows)]
fn show_no_activate(win: &WebviewWindow) -> Result<(), String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNOACTIVATE};
    // Tauri hands back the `windows` crate's HWND wrapper; windows-sys
    // spells the same handle as a raw pointer.
    let hwnd = win.hwnd().map_err(|e| e.to_string())?;
    unsafe { ShowWindow(hwnd.0, SW_SHOWNOACTIVATE) };
    Ok(())
}

#[cfg(not(windows))]
fn show_no_activate(win: &WebviewWindow) -> Result<(), String> {
    win.show().map_err(|e| e.to_string())
}

/// Hide the window. Windows needs the raw `ShowWindow(SW_HIDE)` too: tao
/// applies visibility by *diffing* its internal `VISIBLE` flag, and
/// `show_no_activate` above bypasses tao entirely, so tao's flag stays
/// "hidden" while the window is on screen — a plain `win.hide()` then
/// computes an empty diff and never calls `ShowWindow(SW_HIDE)`, leaving
/// the overlay stuck visible after an off-toggle.
#[cfg(windows)]
fn hide_window(win: &WebviewWindow) -> Result<(), String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
    let _ = win.hide();
    let hwnd = win.hwnd().map_err(|e| e.to_string())?;
    unsafe { ShowWindow(hwnd.0, SW_HIDE) };
    Ok(())
}

#[cfg(not(windows))]
fn hide_window(win: &WebviewWindow) -> Result<(), String> {
    win.hide().map_err(|e| e.to_string())
}

/// Apply the full overlay state in one call: visibility, size, corner,
/// click-through and always-on-top. Called from the main window whenever
/// the user toggles the overlay in Settings or joins/leaves a room.
#[tauri::command]
pub fn overlay_apply(
    app: AppHandle,
    visible: bool,
    click_through: bool,
    position: String,
    width: u32,
    height: u32,
) -> Result<(), String> {
    let width = width.clamp(OVERLAY_MIN_WIDTH, OVERLAY_MAX);
    let height = height.clamp(OVERLAY_MIN_HEIGHT, OVERLAY_MAX);
    let win = window(&app)?;
    if !visible {
        let _ = win.set_ignore_cursor_events(true);
        return hide_window(&win);
    }
    let mon = monitor(&win)?;
    let scale = mon.scale_factor();
    win.set_size(LogicalSize::new(width as f64, height as f64))
        .map_err(|e| e.to_string())?;
    win.set_always_on_top(true).map_err(|e| e.to_string())?;
    win.set_ignore_cursor_events(click_through)
        .map_err(|e| e.to_string())?;
    let (x, y) = corner_xy(&mon, width as f64 * scale, height as f64 * scale, &position);
    win.set_position(PhysicalPosition::new(x, y))
        .map_err(|e| e.to_string())?;
    show_no_activate(&win)
}

/// Resize to a new participant count while preserving the anchored edges
/// (a bottom/right-anchored overlay grows upward/leftward in place instead
/// of jumping back to its corner — and a user-dragged overlay stays put).
#[tauri::command]
pub fn overlay_resize(
    app: AppHandle,
    position: String,
    width: u32,
    height: u32,
) -> Result<(), String> {
    let width = width.clamp(OVERLAY_MIN_WIDTH, OVERLAY_MAX);
    let height = height.clamp(OVERLAY_MIN_HEIGHT, OVERLAY_MAX);
    let win = window(&app)?;
    let mon = monitor(&win)?;
    let scale = mon.scale_factor();
    let cur_pos = win.outer_position().map_err(|e| e.to_string())?;
    let cur_size = win.outer_size().map_err(|e| e.to_string())?;
    let new_w = (width as f64 * scale) as i32;
    let new_h = (height as f64 * scale) as i32;
    let x = if position.contains("right") {
        cur_pos.x + cur_size.width as i32 - new_w
    } else {
        cur_pos.x
    };
    let y = if position.contains("bottom") {
        cur_pos.y + cur_size.height as i32 - new_h
    } else {
        cur_pos.y
    };
    win.set_size(LogicalSize::new(width as f64, height as f64))
        .map_err(|e| e.to_string())?;
    win.set_position(PhysicalPosition::new(x, y))
        .map_err(|e| e.to_string())?;
    Ok(())
}
