//! Opt-in test for Windows: cargo test -p lanvoice webview_udp_ports -- --ignored --nocapture
//! The overlay must exist too: the second controller can reset WebRTC port policy.
use super::*;
use std::{borrow::Cow, sync::mpsc, thread, time::Duration};
use tauri::utils::{
    assets::{AssetKey, AssetsIter, CspHash},
    config::AppDirectoriesOverride,
};

// Exercise the actual Tauri windows, but don't start LanVoice's networking,
// mic or real profile. No dev server or front-end build is needed.
struct TestPage;
impl tauri::Assets<tauri::Wry> for TestPage {
    fn get(&self, _: &AssetKey) -> Option<Cow<'_, [u8]>> {
        Some(Cow::Borrowed(b"<!doctype html><title>RTC test</title>"))
    }
    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }
    fn csp_hashes(&self, _: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

// Gather host candidates for a data channel and a separate audio/video link.
const PROBE: &str = r#"(() => {
    if (document.title !== 'RTC test') return null;
    if (window.peers) return window.result || null;
    window.peers = [new RTCPeerConnection(), new RTCPeerConnection()];
    const ports = [[], []];
    let done = 0;
    window.peers.forEach(async (pc, i) => {
        pc.onicecandidate = ({candidate: c}) => {
            if (c && c.protocol === 'udp' && c.type === 'host') ports[i].push(c.port);
            if (!c && ++done === 2) window.result = ports;
        };
        if (i) { pc.addTransceiver('audio'); pc.addTransceiver('video'); }
        else pc.createDataChannel('invitation');
        await pc.setLocalDescription();
    });
    return null;
})()"#;

#[test]
#[ignore = "requires an interactive Windows desktop and WebView2"]
fn webview_udp_ports() -> Result<(), Box<dyn std::error::Error>> {
    let dir = std::env::temp_dir().join(format!("lv-ports-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&dir)?;
    let range = PortRange {
        min: 18500,
        max: 18549,
    };
    fs::write(dir.join("webrtc-ports.json"), serde_json::to_vec(&range)?)?;
    let mut context = tauri::generate_context!();
    context.config_mut().build.dev_url = None;
    context.config_mut().app.app_directories_override =
        Some(AppDirectoriesOverride::Root(dir.clone()));
    for window in &mut context.config_mut().app.windows {
        window.visible = false;
    }
    context.set_assets(Box::new(TestPage));
    let (tx, rx) = mpsc::channel();
    let app = tauri::Builder::default()
        .any_thread()
        .setup(move |app| {
            create_windows(app)?;
            let overlay = app.get_webview_window("overlay").unwrap();
            let state = app.state::<PortState>();
            assert_eq!(state.settings.lock().unwrap().active, Some(range));
            let main = app.get_webview_window("main").unwrap();
            let handle = app.handle().clone();
            thread::spawn(move || {
                for _ in 0..100 {
                    thread::sleep(Duration::from_millis(100));
                    let (send, receive) = mpsc::channel();
                    if main
                        .eval_with_callback(PROBE, move |s| {
                            let _ = send.send(s);
                        })
                        .is_err()
                    {
                        break;
                    }
                    let Ok(result) = receive.recv_timeout(Duration::from_secs(2)) else {
                        break;
                    };
                    if result != "null" {
                        let _ = tx.send(result);
                        break;
                    }
                }
                // Close both controllers before exit to release the temporary profile.
                let _ = overlay.destroy();
                let _ = main.destroy();
                handle.exit(0);
            });
            Ok(())
        })
        .build(context)?;
    app.run_return(|_, _| {});
    // WebView2 releases its profile locks asynchronously on browser shutdown.
    for _ in 0..20 {
        if fs::remove_dir_all(&dir).is_ok() {
            break;
        }
        thread::sleep(Duration::from_millis(100));
    }
    let result = rx.recv_timeout(Duration::from_secs(1))?;
    eprintln!("Local UDP ports by connection: {result}");
    let ports: Vec<Vec<u16>> = serde_json::from_str(&result)?;
    assert_eq!(ports.len(), 2);
    assert!(ports.iter().all(|p| !p.is_empty()));
    assert!(ports
        .iter()
        .flatten()
        .all(|p| (range.min..=range.max).contains(p)));
    Ok(())
}
