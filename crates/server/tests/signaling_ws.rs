//! End-to-end over plain `ws://`: a wrong password is denied, the right one
//! gets a welcome, and repeated failures do not lock the client out (no
//! attempt throttling — connections are expected on a trusted LAN).

use futures_util::{SinkExt, StreamExt};
use protocol::{Envelope, Message};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message as Wire},
};

async fn hello(addr: std::net::SocketAddr, password: Option<&str>) -> String {
    let tcp = TcpStream::connect(addr).await.unwrap();
    let ws_config = WebSocketConfig {
        max_message_size: Some(server::MAX_WS_MESSAGE),
        max_frame_size: Some(server::MAX_WS_MESSAGE),
        ..Default::default()
    };
    let url = format!("ws://{addr}/ws");
    let (mut socket, _) = client_async_with_config(url, tcp, Some(ws_config))
        .await
        .unwrap();
    let hello = Envelope::encode(&Message::Hello {
        name: "Tester".into(),
        password: password.map(|p| p.to_string()),
        avatar: None,
        about: String::new(),
        color: String::new(),
        client_id: String::new(),
    });
    socket.send(Wire::Text(hello)).await.unwrap();
    match tokio::time::timeout(std::time::Duration::from_secs(5), socket.next()).await {
        Ok(Some(Ok(Wire::Text(text)))) => text,
        other => panic!("unexpected first message: {other:?}"),
    }
}

#[tokio::test]
async fn wrong_password_denied_right_one_welcomed() {
    let listener = server::bind("127.0.0.1:0".parse().unwrap()).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = server::serve(
            listener,
            Some("secret".into()),
            None,
            std::future::pending::<()>(),
        )
        .await;
    });

    for _ in 0..6 {
        let denied = hello(addr, Some("wrong")).await;
        assert!(denied.contains("\"type\":\"denied\""), "got: {denied}");
    }
    // No throttling: the correct password still works right away.
    let welcome = hello(addr, Some("secret")).await;
    assert!(welcome.contains("\"type\":\"welcome\""), "got: {welcome}");
    // The flag (never the password) lets clients publish accurate listing
    // metadata for rooms they host.
    assert!(
        welcome.contains("\"password_protected\":true"),
        "got: {welcome}"
    );
    assert!(!welcome.contains("secret"), "password must not leak: {welcome}");
}

#[tokio::test]
async fn health_reports_discovery_metadata() {
    let listener = server::bind("127.0.0.1:0".parse().unwrap()).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = server::serve(
            listener,
            Some("secret".into()),
            Some("Игровая комната".into()),
            std::future::pending::<()>(),
        )
        .await;
    });

    let mut tcp = TcpStream::connect(addr).await.unwrap();
    tcp.write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut raw = String::new();
    tokio::time::timeout(std::time::Duration::from_secs(5), tcp.read_to_string(&mut raw))
        .await
        .unwrap()
        .unwrap();
    assert!(raw.contains("200"), "got: {raw}");
    assert!(raw.contains("\"app\":\"lanvoice\""), "got: {raw}");
    assert!(raw.contains("\"name\":\"Игровая комната\""), "got: {raw}");
    assert!(raw.contains("\"password_protected\":true"), "got: {raw}");
    assert!(raw.contains("\"peers\":0"), "got: {raw}");
    assert!(!raw.contains("secret"), "password must not leak: {raw}");
}

#[tokio::test]
async fn open_room_welcomes_without_password() {
    let listener = server::bind("127.0.0.1:0".parse().unwrap()).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = server::serve(listener, None, None, std::future::pending::<()>()).await;
    });

    let welcome = hello(addr, None).await;
    assert!(welcome.contains("\"type\":\"welcome\""), "got: {welcome}");
    assert!(
        welcome.contains("\"password_protected\":false"),
        "got: {welcome}"
    );
}
