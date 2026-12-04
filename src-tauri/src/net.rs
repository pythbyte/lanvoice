use crate::state::{AppState, NetHandle};
use futures_util::{SinkExt, StreamExt};
use protocol::{Envelope, Message};
use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};
use tauri::{AppHandle, Emitter, State};
use tokio::{
    net::{lookup_host, UdpSocket},
    sync::{mpsc, oneshot},
};
use tokio_tungstenite::{connect_async, tungstenite::Message as Wire};

#[tauri::command]
pub fn local_ip() -> String {
    local_ip_address::local_ip()
        .map(|ip| ip.to_string())
        .unwrap_or_default()
}

#[tauri::command]
pub async fn host_start(
    state: State<'_, AppState>,
    port: u16,
    password: Option<String>,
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
        let _ = server::serve(listener, password, async move {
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
}

#[tauri::command]
pub async fn connect(
    app: AppHandle,
    state: State<'_, AppState>,
    addr: String,
    name: String,
    password: Option<String>,
) -> Result<(), String> {
    drop_connection(&state);

    let target = lookup_host(&addr)
        .await
        .map_err(|e| format!("Неверный адрес: {e}"))?
        .next()
        .ok_or("Адрес не найден")?;

    let url = format!("ws://{target}/ws");
    let (socket, _) = tokio::time::timeout(Duration::from_secs(5), connect_async(url))
        .await
        .map_err(|_| "Таймаут подключения".to_string())?
        .map_err(|e| format!("Не удалось подключиться: {e}"))?;

    let ip = lan_ip_for(target).await;
    *state.lan_ip.lock().unwrap() = Some(ip);

    let (mut sink, mut stream) = socket.split();
    let hello = Envelope::encode(&Message::Hello { name, password });
    sink.send(Wire::Text(hello))
        .await
        .map_err(|e| e.to_string())?;

    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
    *state.net.lock().unwrap() = Some(NetHandle { tx, _stop: stop_tx });

    tauri::async_runtime::spawn(async move {
        while let Some(text) = rx.recv().await {
            if sink.send(Wire::Text(text)).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });

    tauri::async_runtime::spawn(async move {
        loop {
            tokio::select! {
                incoming = stream.next() => match incoming {
                    Some(Ok(Wire::Text(text))) => {
                        let _ = app.emit("net-msg", text);
                    }
                    Some(Ok(Wire::Close(_))) | Some(Err(_)) | None => break,
                    _ => {}
                },
                _ = &mut stop_rx => break,
            }
        }
        let _ = app.emit("net-closed", ());
    });

    Ok(())
}

#[tauri::command]
pub fn send(state: State<'_, AppState>, msg: String) -> Result<(), String> {
    Envelope::decode(&msg).map_err(|e| format!("Некорректное сообщение: {e}"))?;
    let net = state.net.lock().unwrap();
    let handle = net.as_ref().ok_or_else(|| "Нет соединения".to_string())?;
    handle
        .tx
        .send(msg)
        .map_err(|_| "Соединение закрыто".to_string())
}

#[tauri::command]
pub fn disconnect(state: State<'_, AppState>) {
    drop_connection(&state);
}
