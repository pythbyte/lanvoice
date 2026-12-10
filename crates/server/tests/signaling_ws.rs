//! End-to-end over plain `ws://`: password rooms use a challenge/response
//! handshake (the password never travels), failed proofs are throttled per
//! source IP, and open rooms welcome immediately.

use futures_util::{SinkExt, StreamExt};
use protocol::{Envelope, MediaState, Message};
use std::{net::SocketAddr, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::{protocol::WebSocketConfig, Message as Wire},
    WebSocketStream,
};

type Socket = WebSocketStream<TcpStream>;

async fn start(password: Option<&str>, name: Option<&str>) -> SocketAddr {
    start_inner(password, name, None).await
}

/// Bare server with a launch-time designated admin client_id.
async fn start_with_admin(admin_client_id: &str) -> SocketAddr {
    start_inner(None, None, Some(admin_client_id)).await
}

async fn start_inner(
    password: Option<&str>,
    name: Option<&str>,
    admin_client_id: Option<&str>,
) -> SocketAddr {
    let listener = server::bind("127.0.0.1:0".parse().unwrap()).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let password = password.map(String::from);
    let name = name.map(String::from);
    let admin_client_id = admin_client_id.map(String::from);
    tokio::spawn(async move {
        let _ = server::serve(
            listener,
            password,
            name,
            admin_client_id,
            std::future::pending::<()>(),
        )
        .await;
    });
    addr
}

async fn connect(addr: SocketAddr) -> Socket {
    let tcp = TcpStream::connect(addr).await.unwrap();
    let ws_config = WebSocketConfig {
        max_message_size: Some(server::MAX_WS_MESSAGE),
        max_frame_size: Some(server::MAX_WS_MESSAGE),
        ..Default::default()
    };
    let url = format!("ws://{addr}/ws");
    let (socket, _) = client_async_with_config(url, tcp, Some(ws_config))
        .await
        .unwrap();
    socket
}

fn hello_text(name: &str, proof: Option<String>) -> String {
    Envelope::encode(&Message::Hello {
        name: name.into(),
        proof,
        avatar: None,
        about: String::new(),
        color: String::new(),
        client_id: String::new(),
    })
}

async fn next_text(socket: &mut Socket) -> String {
    match tokio::time::timeout(Duration::from_secs(5), socket.next()).await {
        Ok(Some(Ok(Wire::Text(text)))) => text,
        other => panic!("unexpected frame: {other:?}"),
    }
}

fn hello_text_as(name: &str, client_id: &str) -> String {
    Envelope::encode(&Message::Hello {
        name: name.into(),
        proof: None,
        avatar: None,
        about: String::new(),
        color: String::new(),
        client_id: client_id.into(),
    })
}

/// Open-room handshake carrying a stable client_id (admin tests).
async fn handshake_as(addr: SocketAddr, name: &str, client_id: &str) -> (Socket, String) {
    let mut socket = connect(addr).await;
    socket
        .send(Wire::Text(hello_text_as(name, client_id)))
        .await
        .unwrap();
    let reply = next_text(&mut socket).await;
    (socket, reply)
}

async fn handshake(addr: SocketAddr, password: Option<&str>) -> (Socket, String) {
    let mut socket = connect(addr).await;
    socket
        .send(Wire::Text(hello_text("Tester", None)))
        .await
        .unwrap();
    let mut reply = next_text(&mut socket).await;
    if reply.contains("\"type\":\"challenge\"") {
        let decoded = Envelope::decode(&reply).unwrap();
        let Message::Challenge { nonce } = decoded.msg else {
            panic!("expected challenge");
        };
        let proof = password.map(|p| server::password_proof(p, &nonce));
        socket
            .send(Wire::Text(hello_text("Tester", proof)))
            .await
            .unwrap();
        reply = next_text(&mut socket).await;
    }
    (socket, reply)
}

#[tokio::test]
async fn open_room_welcomes_without_challenge() {
    let addr = start(None, None).await;
    let (_socket, welcome) = handshake(addr, None).await;
    assert!(welcome.contains("\"type\":\"welcome\""), "got: {welcome}");
    assert!(
        welcome.contains("\"password_protected\":false"),
        "got: {welcome}"
    );
}

#[tokio::test]
async fn password_room_requires_valid_proof() {
    let addr = start(Some("secret"), None).await;

    let (_s, denied) = handshake(addr, Some("wrong")).await;
    assert!(denied.contains("\"type\":\"denied\""), "got: {denied}");

    let (_s, denied) = handshake(addr, None).await;
    assert!(denied.contains("\"type\":\"denied\""), "got: {denied}");

    let (_s, welcome) = handshake(addr, Some("secret")).await;
    assert!(welcome.contains("\"type\":\"welcome\""), "got: {welcome}");
    assert!(
        welcome.contains("\"password_protected\":true"),
        "got: {welcome}"
    );
    assert!(!welcome.contains("secret"), "password must not leak: {welcome}");
}

#[tokio::test]
async fn first_hello_never_welcomes_a_password_room() {
    let addr = start(Some("secret"), None).await;
    let mut socket = connect(addr).await;
    socket
        .send(Wire::Text(hello_text("Tester", Some("anything".into()))))
        .await
        .unwrap();
    let reply = next_text(&mut socket).await;
    assert!(reply.contains("\"type\":\"challenge\""), "got: {reply}");
}

#[tokio::test]
async fn proof_is_bound_to_the_nonce() {
    let addr = start(Some("secret"), None).await;
    let mut socket = connect(addr).await;
    socket
        .send(Wire::Text(hello_text("Tester", None)))
        .await
        .unwrap();
    let challenge = next_text(&mut socket).await;
    assert!(challenge.contains("\"type\":\"challenge\""));
    let replayed = server::password_proof("secret", "some-other-nonce");
    socket
        .send(Wire::Text(hello_text("Tester", Some(replayed))))
        .await
        .unwrap();
    let reply = next_text(&mut socket).await;
    assert!(reply.contains("\"type\":\"denied\""), "got: {reply}");
}

#[tokio::test]
async fn repeated_failures_are_throttled() {
    let addr = start(Some("secret"), None).await;
    for _ in 0..server::AUTH_MAX_FAILURES_LOOPBACK {
        let (_s, denied) = handshake(addr, Some("wrong")).await;
        assert!(denied.contains("\"type\":\"denied\""), "got: {denied}");
    }
    let mut socket = connect(addr).await;
    socket
        .send(Wire::Text(hello_text("Tester", None)))
        .await
        .unwrap();
    let reply = next_text(&mut socket).await;
    assert!(reply.contains("\"type\":\"denied\""), "got: {reply}");
    assert!(reply.contains("Слишком много"), "got: {reply}");
}

#[tokio::test]
async fn state_changes_are_sent_as_lightweight_peer_state() {
    let addr = start(None, None).await;
    let (mut a, welcome_a) = handshake(addr, None).await;
    assert!(welcome_a.contains("\"type\":\"welcome\""));
    let (mut b, welcome_b) = handshake(addr, None).await;
    assert!(welcome_b.contains("\"type\":\"welcome\""));

    let joined = next_text(&mut a).await;
    assert!(joined.contains("\"type\":\"peer_joined\""), "got: {joined}");

    let state = MediaState {
        muted: true,
        ..MediaState::default()
    };
    b.send(Wire::Text(Envelope::encode(&Message::SetState { state })))
        .await
        .unwrap();
    let update = next_text(&mut a).await;
    assert!(update.contains("\"type\":\"peer_state\""), "got: {update}");
    assert!(!update.contains("\"avatar\""), "got: {update}");
}

#[tokio::test]
async fn bare_server_first_joiner_is_not_admin() {
    // No designated admin at launch: connecting first to the empty
    // server grants nothing, to anyone.
    let addr = start(None, None).await;
    let (_a, welcome_a) = handshake_as(addr, "First", "first-client-1").await;
    assert!(welcome_a.contains("\"admin\":false"), "got: {welcome_a}");
    let (_b, welcome_b) = handshake_as(addr, "Second", "second-client-2").await;
    assert!(!welcome_b.contains("\"admin\":true"), "got: {welcome_b}");
}

#[tokio::test]
async fn designated_client_is_admin_even_joining_second_and_no_promotion() {
    let addr = start_with_admin("host-client-1").await;

    // A guest arriving first is not admin for being first.
    let (mut guest, welcome_guest) = handshake_as(addr, "Guest", "guest-client-1").await;
    assert!(
        welcome_guest.contains("\"admin\":false"),
        "got: {welcome_guest}"
    );

    // The designated client is admin whenever it joins.
    let (host, welcome_host) = handshake_as(addr, "Hosty", "host-client-1").await;
    assert!(welcome_host.contains("\"admin\":true"), "got: {welcome_host}");
    let joined = next_text(&mut guest).await;
    assert!(joined.contains("\"admin\":true"), "got: {joined}");

    // Host leaves: nobody is promoted in its place.
    drop(host);
    let left = next_text(&mut guest).await;
    assert!(left.contains("\"type\":\"peer_left\""), "got: {left}");
    let (_late, welcome_late) = handshake_as(addr, "Late", "late-client-2").await;
    assert!(
        !welcome_late.contains("\"admin\":true"),
        "late joiner promoted or guest kept admin: {welcome_late}"
    );

    // The designated client reclaims admin on rejoin (same client_id,
    // fresh session id).
    let (_host2, welcome_host2) = handshake_as(addr, "Hosty", "host-client-1").await;
    assert!(
        welcome_host2.contains("\"admin\":true"),
        "designated admin did not reclaim: {welcome_host2}"
    );
}

#[tokio::test]
async fn health_reports_discovery_metadata() {
    let addr = start(Some("secret"), Some("Игровая комната")).await;

    let mut tcp = TcpStream::connect(addr).await.unwrap();
    tcp.write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut raw = String::new();
    tokio::time::timeout(Duration::from_secs(5), tcp.read_to_string(&mut raw))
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
