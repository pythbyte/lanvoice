use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};

/// Texts of the tray menu, tooltip and the "still running" notification.
/// The frontend owns the UI language and pushes these with every tray state
/// sync; until the first sync the Russian defaults are used.
#[derive(Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayLabels {
    pub show: String,
    pub mic: String,
    pub sound: String,
    pub quit: String,
    pub unread: String,
    pub notice_title: String,
    pub notice_body: String,
}

impl Default for TrayLabels {
    fn default() -> Self {
        Self {
            show: "Открыть".into(),
            mic: "Микрофон".into(),
            sound: "Звук".into(),
            quit: "Выход".into(),
            unread: "LanVoice — непрочитанных: {n}".into(),
            notice_title: "LanVoice в трее".into(),
            notice_body: "Приложение продолжает работать в фоновом режиме".into(),
        }
    }
}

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
    labels: &TrayLabels,
) -> tauri::Result<Menu<tauri::Wry>> {
    let show = MenuItem::with_id(app, "show", &labels.show, true, None::<&str>)?;
    let mute =
        CheckMenuItem::with_id(app, "toggle-mute", &labels.mic, enabled, muted, None::<&str>)?;
    let deafen = CheckMenuItem::with_id(
        app,
        "toggle-deafen",
        &labels.sound,
        enabled,
        deafened,
        None::<&str>,
    )?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", &labels.quit, true, None::<&str>)?;
    Menu::with_items(app, &[&show, &mute, &deafen, &sep, &quit])
}

fn hue_of(r: f32, g: f32, b: f32) -> f32 {
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let delta = max - min;
    if delta == 0.0 {
        return 0.0;
    }
    let mut hue = if max == r {
        (g - b) / delta % 6.0
    } else if max == g {
        (b - r) / delta + 2.0
    } else {
        (r - g) / delta + 4.0
    };
    if hue < 0.0 {
        hue += 6.0;
    }
    hue * 60.0
}

fn hsv_to_rgb(h: f32, s: f32, v: f32) -> (f32, f32, f32) {
    let c = v * s;
    let x = c * (1.0 - ((h / 60.0) % 2.0 - 1.0).abs());
    let m = v - c;
    let (r, g, b) = if h < 60.0 {
        (c, x, 0.0)
    } else if h < 120.0 {
        (x, c, 0.0)
    } else if h < 180.0 {
        (0.0, c, x)
    } else if h < 240.0 {
        (0.0, x, c)
    } else if h < 300.0 {
        (x, 0.0, c)
    } else {
        (c, 0.0, x)
    };
    (r + m, g + m, b + m)
}

/// Recolor the (blue) app icon to the theme accent by shifting hue while
/// keeping each pixel's saturation/value: the white glyph (saturation 0)
/// stays white, the blue tile becomes the accent color.
fn tint_icon(base: &Image<'_>, accent: (u8, u8, u8)) -> Image<'static> {
    let accent_hue = hue_of(
        accent.0 as f32 / 255.0,
        accent.1 as f32 / 255.0,
        accent.2 as f32 / 255.0,
    );
    let mut rgba = base.rgba().to_vec();
    for px in rgba.chunks_exact_mut(4) {
        if px[3] == 0 {
            continue;
        }
        let r = px[0] as f32 / 255.0;
        let g = px[1] as f32 / 255.0;
        let b = px[2] as f32 / 255.0;
        let max = r.max(g).max(b);
        let min = r.min(g).min(b);
        let delta = max - min;
        if delta < 0.08 {
            continue;
        }
        let sat = if max == 0.0 { 0.0 } else { delta / max };
        let (nr, ng, nb) = hsv_to_rgb(accent_hue, sat, max);
        px[0] = (nr * 255.0).round() as u8;
        px[1] = (ng * 255.0).round() as u8;
        px[2] = (nb * 255.0).round() as u8;
    }
    Image::new_owned(rgba, base.width(), base.height())
}

fn parse_hex_color(s: &str) -> Option<(u8, u8, u8)> {
    let hex = s.trim().trim_start_matches('#');
    if hex.len() != 6 {
        return None;
    }
    Some((
        u8::from_str_radix(&hex[0..2], 16).ok()?,
        u8::from_str_radix(&hex[2..4], 16).ok()?,
        u8::from_str_radix(&hex[4..6], 16).ok()?,
    ))
}

/// Tint the tray icon with the current theme's accent color.
#[tauri::command]
pub fn set_tray_icon_color(app: AppHandle, accent: String) -> Result<(), String> {
    let Some(tray) = app.tray_by_id("main") else {
        return Ok(());
    };
    let Some(base) = app.default_window_icon() else {
        return Ok(());
    };
    let Some(rgb) = parse_hex_color(&accent) else {
        return Ok(());
    };
    let icon = tint_icon(&base, rgb);
    tray.set_icon(Some(icon)).map_err(|e| e.to_string())
}

fn tooltip(unread: u32, labels: &TrayLabels) -> String {
    if unread > 0 {
        labels.unread.replace("{n}", &unread.to_string())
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
    labels: TrayLabels,
) -> Result<(), String> {
    if let Ok(mut stored) = app.state::<crate::state::AppState>().tray_labels.lock() {
        *stored = Some(labels.clone());
    }
    let Some(tray) = app.tray_by_id("main") else {
        return Ok(());
    };
    let menu = build_menu(&app, muted, deafened, enabled, &labels).map_err(|e| e.to_string())?;
    tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
    tray.set_tooltip(Some(tooltip(unread, &labels)))
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn init(app: &tauri::App) -> tauri::Result<()> {
    let menu = build_menu(app.handle(), false, false, false, &TrayLabels::default())?;
    let mut builder = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .tooltip("LanVoice")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main(app),
            "toggle-mute" => {
                let _ = app.emit_to("main", "tray-toggle", "mute");
            }
            "toggle-deafen" => {
                let _ = app.emit_to("main", "tray-toggle", "deafen");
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tint_shifts_blue_to_accent_and_keeps_white() {
        // 2x1: app-blue tile pixel + white glyph pixel.
        let base = Image::new_owned(vec![70, 137, 255, 255, 255, 255, 255, 255], 2, 1);
        let tinted = tint_icon(&base, (255, 200, 0));
        let rgba = tinted.rgba();
        // Yellow accent: red/green high, blue low.
        assert!(rgba[0] > 200 && rgba[1] > 150 && rgba[2] < 80, "got {:?}", &rgba[0..4]);
        // White stays white.
        assert_eq!(&rgba[4..8], &[255, 255, 255, 255]);
    }

    #[test]
    fn parse_hex_color_validates() {
        assert_eq!(parse_hex_color("#4c8dff"), Some((76, 141, 255)));
        assert_eq!(parse_hex_color("ffc800"), Some((255, 200, 0)));
        assert_eq!(parse_hex_color("#xyz"), None);
        assert_eq!(parse_hex_color("#12345"), None);
    }

    #[test]
    fn hue_of_stays_within_a_circle_for_pinks() {
        for (r, g, b) in [(1.0, 0.31, 0.6), (0.86, 0.15, 0.47), (1.0, 0.0, 0.67)] {
            let hue = hue_of(r, g, b);
            assert!((300.0..360.0).contains(&hue), "hue {hue} for ({r}, {g}, {b})");
        }
        assert!((hue_of(1.0, 0.0, 0.0) - 0.0).abs() < 1e-3);
        assert!((hue_of(0.0, 1.0, 0.0) - 120.0).abs() < 1e-3);
        assert!((hue_of(0.0, 0.0, 1.0) - 240.0).abs() < 1e-3);
    }
}
