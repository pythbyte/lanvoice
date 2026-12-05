use crate::state::{AppState, NetHandle};
use futures_util::{SinkExt, StreamExt};
use protocol::{Envelope, Message};
use serde::Serialize;
use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};
use tauri::{AppHandle, Emitter, State};
use tokio::{
    net::{lookup_host, TcpStream, UdpSocket},
    sync::{mpsc, oneshot},
    time::timeout,
};
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message as Wire},
};

/// Upper bound for the outbound queue towards the signaling server.
/// `send()` fails fast instead of buffering without limit.
const OUTBOUND_QUEUE: usize = 64;
/// The server pings every 15s; a peer connection silent for this long is dead.
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const SEND_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Serialize, Clone)]
struct NetMsg {
    generation: u64,
    text: String,
}

#[tauri::command]
pub fn local_ip() -> String {
    local_ip_address::local_ip()
        .map(|ip| ip.to_string())
        .unwrap_or_default()
}

/// One discovered LanVoice room from a LAN scan.
#[derive(Serialize, Clone)]
pub struct DiscoveredServer {
    pub addr: String,
    pub name: String,
    pub password_protected: bool,
    pub peers: usize,
    pub version: u64,
}

/// Probe every host of the local /24 on the default signaling port for a
/// LanVoice `/health` response. Found rooms are emitted live as
/// `lan-found` events and also returned in full at the end. Probes are
/// shallow HTTP GETs with a short timeout and bounded concurrency, so a
/// full sweep of a quiet subnet takes a few seconds at most.
#[tauri::command]
pub async fn scan_lan(app: AppHandle) -> Result<Vec<DiscoveredServer>, String> {
    use futures_util::{stream, StreamExt};

    const SCAN_PORT: u16 = 7777;
    const PROBE_TIMEOUT: Duration = Duration::from_millis(600);
    const CONCURRENCY: usize = 32;

    let IpAddr::V4(local) = local_ip_address::local_ip().map_err(|e| e.to_string())? else {
        return Ok(Vec::new());
    };
    let octets = local.octets();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(PROBE_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())?;

    let found: Vec<DiscoveredServer> = stream::iter(1u8..=254)
        .map(|last| {
            let app = app.clone();
            let client = client.clone();
            async move {
                let ip = IpAddr::V4(std::net::Ipv4Addr::new(octets[0], octets[1], octets[2], last));
                let url = format!("http://{ip}:{SCAN_PORT}/health");
                let resp = match timeout(PROBE_TIMEOUT, client.get(&url).send()).await {
                    Ok(Ok(resp)) if resp.status().is_success() => resp,
                    _ => return None,
                };
                let text = match timeout(PROBE_TIMEOUT, resp.text()).await {
                    Ok(Ok(text)) => text,
                    _ => return None,
                };
                let value: serde_json::Value = serde_json::from_str(&text).ok()?;
                if value.get("app").and_then(|v| v.as_str()) != Some("lanvoice") {
                    return None;
                }
                let server = DiscoveredServer {
                    addr: format!("{ip}:{SCAN_PORT}"),
                    name: value
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    password_protected: value
                        .get("password_protected")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    peers: value.get("peers").and_then(|v| v.as_u64()).unwrap_or(0) as usize,
                    version: value.get("version").and_then(|v| v.as_u64()).unwrap_or(0),
                };
                let _ = app.emit("lan-found", server.clone());
                Some(server)
            }
        })
        .buffer_unordered(CONCURRENCY)
        .filter_map(|r| async move { r })
        .collect()
        .await;
    Ok(found)
}

#[tauri::command]
pub async fn host_start(
    state: State<'_, AppState>,
    port: u16,
    password: Option<String>,
    name: Option<String>,
) -> Result<u16, String> {
    if state.host.lock().unwrap().is_some() {
        return Err("Сервер уже запущен".into());
    }
    let listener = server::bind(SocketAddr::from(([0, 0, 0, 0], port)))
        .await
        .map_err(|e| format!("Не удалось занять порт {port}: {e}"))?;
    let bound = listener.local_addr().map_err(|e| e.to_string())?.port();
    let (tx, rx) = oneshot::channel::<()>();
    *state.host.lock().unwrap() = Some(tx);
    tauri::async_runtime::spawn(async move {
        let _ = server::serve(listener, password, name, async move {
            let _ = rx.await;
        })
        .await;
    });
    Ok(bound)
}

#[tauri::command]
pub fn host_stop(state: State<'_, AppState>) {
    state.host.lock().unwrap().take();
}

async fn lan_ip_for(target: SocketAddr) -> IpAddr {
    let probe = async {
        let socket = UdpSocket::bind("0.0.0.0:0").await.ok()?;
        socket.connect(target).await.ok()?;
        socket.local_addr().ok().map(|a| a.ip())
    };
    match probe.await {
        Some(ip) if !ip.is_loopback() && !ip.is_unspecified() => ip,
        _ => local_ip_address::local_ip().unwrap_or(IpAddr::from([127, 0, 0, 1])),
    }
}

fn drop_connection(state: &AppState) {
    state.net.lock().unwrap().take();
    state.invalidate_generation();
    // Shares from the previous session stop working immediately.
    state.clear_files();
}

fn cancelled() -> String {
    "Подключение отменено".to_string()
}

#[tauri::command]
pub async fn connect(
    app: AppHandle,
    state: State<'_, AppState>,
    addr: String,
    name: String,
    password: Option<String>,
    avatar: Option<String>,
    about: Option<String>,
    color: Option<String>,
    generation: u64,
) -> Result<(), String> {
    drop_connection(&state);
    state.set_generation(generation);

    let target = lookup_host(&addr)
        .await
        .map_err(|e| format!("Неверный адрес: {e}"))?
        .next()
        .ok_or("Адрес не найден")?;

    let tcp = timeout(CONNECT_TIMEOUT, TcpStream::connect(target))
        .await
        .map_err(|_| "Таймаут подключения".to_string())?
        .map_err(|e| format!("Не удалось подключиться: {e}"))?;

    if !state.is_current_generation(generation) {
        return Err(cancelled());
    }

    // Signaling is plain ws:// on a trusted LAN (the file server is separate
    // and still HTTPS with certificate pinning). Hello carries the password.
    let url = format!("ws://{target}/ws");
    let ws_config = WebSocketConfig {
        max_message_size: Some(server::MAX_WS_MESSAGE),
        max_frame_size: Some(server::MAX_WS_MESSAGE),
        ..Default::default()
    };
    let (socket, _) = timeout(
        CONNECT_TIMEOUT,
        client_async_with_config(url, tcp, Some(ws_config)),
    )
    .await
    .map_err(|_| "Таймаут подключения".to_string())?
    .map_err(|e| format!("Не удалось подключиться: {e}"))?;

    if !state.is_current_generation(generation) {
        return Err(cancelled());
    }

    let ip = lan_ip_for(target).await;
    if !state.is_current_generation(generation) {
        return Err(cancelled());
    }
    *state.lan_ip.lock().unwrap() = Some(ip);

    let (mut sink, mut stream) = socket.split();
    let hello = Envelope::encode(&Message::Hello {
        name,
        password,
        avatar,
        about: about.unwrap_or_default(),
        color: color.unwrap_or_default(),
    });
    sink.send(Wire::Text(hello))
        .await
        .map_err(|e| e.to_string())?;

    if !state.is_current_generation(generation) {
        return Err(cancelled());
    }

    let (tx, mut rx) = mpsc::channel::<String>(OUTBOUND_QUEUE);
    let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
    *state.net.lock().unwrap() = Some(NetHandle {
        tx,
        _stop: stop_tx,
        generation,
    });

    tauri::async_runtime::spawn(async move {
        while let Some(text) = rx.recv().await {
            match timeout(SEND_TIMEOUT, sink.send(Wire::Text(text))).await {
                Ok(Ok(())) => {}
                _ => break,
            }
        }
        let _ = timeout(SEND_TIMEOUT, sink.close()).await;
    });

    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                incoming = timeout(IDLE_TIMEOUT, stream.next()) => match incoming {
                    Ok(Some(Ok(Wire::Text(text)))) => {
                        let _ = app.emit("net-msg", NetMsg { generation, text });
                    }
                    Ok(Some(Ok(Wire::Close(_)))) | Ok(Some(Err(_))) | Ok(None) | Err(_) => break,
                    Ok(Some(Ok(_))) => {}
                },
                _ = &mut stop_rx => break,
            }
        }
        let _ = app.emit("net-closed", generation);
    });

    Ok(())
}

#[tauri::command]
pub fn send(state: State<'_, AppState>, msg: String) -> Result<(), String> {
    Envelope::decode(&msg).map_err(|e| format!("Некорректное сообщение: {e}"))?;
    let net = state.net.lock().unwrap();
    let handle = net.as_ref().ok_or_else(|| "Нет соединения".to_string())?;
    handle.tx.try_send(msg).map_err(|e| match e {
        mpsc::error::TrySendError::Full(_) => {
            "Соединение перегружено, сообщение не отправлено".to_string()
        }
        mpsc::error::TrySendError::Closed(_) => "Соединение закрыто".to_string(),
    })
}

#[tauri::command]
pub fn disconnect(state: State<'_, AppState>) {
    drop_connection(&state);
}
