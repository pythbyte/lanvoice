//! End-to-end over plain `ws://`: a wrong password is denied, the right one
//! gets a welcome, and repeated failures do not lock the client out (no
//! attempt throttling — connections are expected on a trusted LAN).

use futures_util::{SinkExt, StreamExt};
use protocol::{Envelope, Message};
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
}

#[tokio::test]
async fn open_room_welcomes_without_password() {
    let listener = server::bind("127.0.0.1:0".parse().unwrap()).await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = server::serve(listener, None, std::future::pending::<()>()).await;
    });

    let welcome = hello(addr, None).await;
    assert!(welcome.contains("\"type\":\"welcome\""), "got: {welcome}");
}
