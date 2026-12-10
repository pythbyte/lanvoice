use std::{net::SocketAddr, time::Duration};

use futures_util::{SinkExt, StreamExt};
use lanvoice_signaling::{app, new_state, normalize_code, Config};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{connect_async, tungstenite::Message, MaybeTlsStream, WebSocketStream};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

async fn start_with(cfg: Config) -> SocketAddr {
    let state = new_state(cfg);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(
            listener,
            app(state).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    addr
}

async fn start() -> SocketAddr {
    start_with(Config::default()).await
}

async fn connect(addr: SocketAddr) -> Ws {
    let (ws, _) = connect_async(format!("ws://{addr}/signal")).await.unwrap();
    ws
}

async fn send(ws: &mut Ws, v: Value) {
    ws.send(Message::Text(v.to_string())).await.unwrap();
}

async fn recv(ws: &mut Ws) -> Value {
    loop {
        let next = tokio::time::timeout(Duration::from_secs(3), ws.next())
            .await
            .expect("timeout");
        match next {
            Some(Ok(Message::Text(t))) => return serde_json::from_str(&t).unwrap(),
            Some(Ok(_)) => continue,
            other => panic!("unexpected: {other:?}"),
        }
    }
}

async fn silent(ws: &mut Ws) -> bool {
    tokio::time::timeout(Duration::from_millis(300), async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Text(_))) => return,
                Some(Ok(_)) => continue,
                _ => return,
            }
        }
    })
    .await
    .is_err()
}

async fn host(addr: SocketAddr, id: &str) -> (Ws, String) {
    let mut ws = connect(addr).await;
    send(&mut ws, json!({"type":"host","peer_id":id})).await;
    let m = recv(&mut ws).await;
    assert_eq!(m["type"], "hosted");
    let code = m["room"].as_str().unwrap().to_string();
    (ws, code)
}

async fn guest(addr: SocketAddr, code: &str, id: &str, host_ws: &mut Ws) -> Ws {
    let mut ws = connect(addr).await;
    send(&mut ws, json!({"type":"join","room":code,"peer_id":id})).await;
    let m = recv(&mut ws).await;
    assert_eq!(m["type"], "joined");
    let p = recv(host_ws).await;
    assert_eq!(p["type"], "peer_joined");
    assert_eq!(p["peer_id"], id);
    ws
}

#[test]
fn code_normalization() {
    assert_eq!(normalize_code("k7qx 9m2p").as_deref(), Some("K7QX-9M2P"));
    assert_eq!(normalize_code("K7QX-9M2P").as_deref(), Some("K7QX-9M2P"));
    assert!(normalize_code("K7QX-9M2").is_none());
    assert!(normalize_code("K7QX-9M20").is_none());
    assert!(normalize_code("").is_none());
}

#[tokio::test]
async fn health_ok() {
    let addr = start().await;
    let (_h, _) = host(addr, "host-1").await;
    let mut s = TcpStream::connect(addr).await.unwrap();
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    s.write_all(b"GET /health HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
        .await
        .unwrap();
    let mut buf = String::new();
    s.read_to_string(&mut buf).await.unwrap();
    assert!(buf.contains("\"status\":\"ok\""));
    assert!(buf.contains("\"rooms\":1"));
}

#[tokio::test]
async fn host_gets_code_and_guest_joins() {
    let addr = start().await;
    let (mut h, code) = host(addr, "host-1").await;
    assert_eq!(code.len(), 9);
    let mut g = connect(addr).await;
    send(&mut g, json!({"type":"join","room":code.to_lowercase(),"peer_id":"guest-1"})).await;
    let j = recv(&mut g).await;
    assert_eq!(j["type"], "joined");
    assert_eq!(j["peers"][0], "host-1");
    let p = recv(&mut h).await;
    assert_eq!(p["type"], "peer_joined");
    assert_eq!(p["peer_id"], "guest-1");
}

#[tokio::test]
async fn wrong_code_rejected() {
    let addr = start().await;
    let mut g = connect(addr).await;
    send(&mut g, json!({"type":"join","room":"AAAA-AAAA","peer_id":"guest-1"})).await;
    let m = recv(&mut g).await;
    assert_eq!(m["type"], "error");
}

#[tokio::test]
async fn routing_host_guest_and_forged_from() {
    let addr = start().await;
    let (mut h, code) = host(addr, "host-1").await;
    let mut g = guest(addr, &code, "guest-1", &mut h).await;
    send(&mut h, json!({"type":"offer","to":"guest-1","data":{"sdp":"o"}})).await;
    let o = recv(&mut g).await;
    assert_eq!(o["type"], "offer");
    assert_eq!(o["from"], "host-1");
    assert_eq!(o["data"]["sdp"], "o");
    send(&mut g, json!({"type":"answer","to":"host-1","from":"evil","data":{"sdp":"a"}})).await;
    let a = recv(&mut h).await;
    assert_eq!(a["type"], "answer");
    assert_eq!(a["from"], "guest-1");
    send(&mut g, json!({"type":"candidate","to":"host-1","data":{"c":1}})).await;
    let c = recv(&mut h).await;
    assert_eq!(c["type"], "candidate");
    send(&mut h, json!({"type":"candidate","to":"guest-1","data":{"c":2}})).await;
    let c2 = recv(&mut g).await;
    assert_eq!(c2["data"]["c"], 2);
}

#[tokio::test]
async fn guest_to_guest_forbidden() {
    let addr = start().await;
    let (mut h, code) = host(addr, "host-1").await;
    let mut g1 = guest(addr, &code, "guest-1", &mut h).await;
    let mut g2 = guest(addr, &code, "guest-2", &mut h).await;
    send(&mut g1, json!({"type":"offer","to":"guest-2","data":{}})).await;
    let e = recv(&mut g1).await;
    assert_eq!(e["type"], "error");
    assert!(silent(&mut g2).await);
}

#[tokio::test]
async fn peer_left_on_guest_disconnect() {
    let addr = start().await;
    let (mut h, code) = host(addr, "host-1").await;
    let g = guest(addr, &code, "guest-1", &mut h).await;
    drop(g);
    let m = recv(&mut h).await;
    assert_eq!(m["type"], "peer_left");
    assert_eq!(m["peer_id"], "guest-1");
}

#[tokio::test]
async fn host_disconnect_closes_room() {
    let addr = start().await;
    let (mut h, code) = host(addr, "host-1").await;
    let mut g = guest(addr, &code, "guest-1", &mut h).await;
    drop(h);
    let m = recv(&mut g).await;
    assert_eq!(m["type"], "peer_left");
    assert_eq!(m["peer_id"], "host-1");
    let mut g2 = connect(addr).await;
    send(&mut g2, json!({"type":"join","room":code,"peer_id":"guest-2"})).await;
    let e = recv(&mut g2).await;
    assert_eq!(e["type"], "error");
}

#[tokio::test]
async fn guest_limit_and_duplicate_id() {
    let cfg = Config {
        max_guests: 1,
        ..Config::default()
    };
    let addr = start_with(cfg).await;
    let (mut h, code) = host(addr, "host-1").await;
    let _g1 = guest(addr, &code, "guest-1", &mut h).await;
    let mut g2 = connect(addr).await;
    send(&mut g2, json!({"type":"join","room":code,"peer_id":"guest-2"})).await;
    let e = recv(&mut g2).await;
    assert_eq!(e["type"], "error");
    assert_eq!(e["message"], "room full");
}

#[tokio::test]
async fn rate_limit_applies() {
    let cfg = Config {
        rate_per_min: 3,
        ..Config::default()
    };
    let addr = start_with(cfg).await;
    let mut last = Value::Null;
    for i in 0..5 {
        let mut g = connect(addr).await;
        send(&mut g, json!({"type":"join","room":"AAAA-AAAA","peer_id":format!("g{i}")})).await;
        last = recv(&mut g).await;
    }
    assert_eq!(last["message"], "rate limited");
}

#[tokio::test]
async fn invalid_message_gets_error() {
    let addr = start().await;
    let mut ws = connect(addr).await;
    ws.send(Message::Text("not json".into())).await.unwrap();
    let e = recv(&mut ws).await;
    assert_eq!(e["type"], "error");
}

async fn http_get(addr: SocketAddr, path: &str) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut s = TcpStream::connect(addr).await.unwrap();
    s.write_all(
        format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").as_bytes(),
    )
    .await
    .unwrap();
    let mut buf = String::new();
    s.read_to_string(&mut buf).await.unwrap();
    buf
}

#[tokio::test]
async fn join_page_offers_app_deep_link() {
    let addr = start().await;
    // Lowercase + missing dash still normalize to the canonical code.
    let page = http_get(addr, "/join/k7qx9m2p").await;
    assert!(page.contains("lanvoice://join/K7QX-9M2P"), "page: {page}");
    assert!(page.contains("K7QX-9M2P"), "page: {page}");

    let page = http_get(addr, "/join/nope").await;
    assert!(!page.contains("lanvoice://"), "page: {page}");
}

#[tokio::test]
async fn public_rooms_lists_only_published_rooms() {
    let addr = start().await;
    // Old-style host payload (no public fields) stays private.
    let (_hp, private_code) = host(addr, "host-private").await;

    let mut h = connect(addr).await;
    send(
        &mut h,
        json!({"type":"host","peer_id":"host-public","public":true,"name":"Игровая","password_protected":true,"peers":3}),
    )
    .await;
    let m = recv(&mut h).await;
    assert_eq!(m["type"], "hosted");
    let code = m["room"].as_str().unwrap().to_string();

    let page = http_get(addr, "/rooms").await;
    assert!(page.contains(&code), "public code missing: {page}");
    assert!(page.contains("Игровая"), "public name missing: {page}");
    assert!(
        page.contains("\"password_protected\":true"),
        "password flag missing: {page}"
    );
    assert!(page.contains("\"peers\":3"), "peers missing: {page}");
    assert!(
        !page.contains(&private_code),
        "private room must not be listed: {page}"
    );
    // The desktop WebView fetches this cross-origin.
    assert!(
        page.to_lowercase().contains("access-control-allow-origin"),
        "CORS header missing: {page}"
    );
}

#[tokio::test]
async fn host_update_toggles_public_listing_and_peers() {
    let addr = start().await;
    let (mut h, code) = host(addr, "host-1").await;

    // Private by default (old-style host payload).
    let page = http_get(addr, "/rooms").await;
    assert!(!page.contains(&code), "room listed before publishing: {page}");

    // Publish: no peers reported by this host payload, so the listing
    // falls back to host + signaling guests.
    send(
        &mut h,
        json!({"type":"update","public":true,"name":"Комната"}),
    )
    .await;
    let page = http_get(addr, "/rooms").await;
    assert!(page.contains(&code), "published code missing: {page}");
    assert!(page.contains("\"peers\":1"), "host-only peers: {page}");

    let _g = guest(addr, &code, "guest-1", &mut h).await;
    let page = http_get(addr, "/rooms").await;
    assert!(page.contains("\"peers\":2"), "guest must count: {page}");

    // Host-reported count (includes LAN-direct peers) wins when sent.
    send(&mut h, json!({"type":"update","peers":7})).await;
    let page = http_get(addr, "/rooms").await;
    assert!(page.contains("\"peers\":7"), "reported peers: {page}");

    // Unpublish: the room leaves the listing again.
    send(&mut h, json!({"type":"update","public":false})).await;
    let page = http_get(addr, "/rooms").await;
    assert!(!page.contains(&code), "room listed after unpublish: {page}");
}

#[tokio::test]
async fn version_endpoint_and_update_push() {
    let cfg = Config {
        latest_version: "0.4.0".into(),
        min_supported_version: "0.3.0".into(),
        download_url: "https://example.com/download".into(),
        ..Config::default()
    };
    let addr = start_with(cfg).await;

    let page = http_get(addr, "/version").await;
    assert!(page.contains("\"latest_version\":\"0.4.0\""), "page: {page}");
    assert!(page.contains("example.com/download"), "page: {page}");

    // Outdated host gets hosted first, then the update push.
    let mut h = connect(addr).await;
    send(
        &mut h,
        json!({"type":"host","peer_id":"old-host","client_version":"0.2.0"}),
    )
    .await;
    let m = recv(&mut h).await;
    assert_eq!(m["type"], "hosted");
    let code = m["room"].as_str().unwrap().to_string();
    let upd = recv(&mut h).await;
    assert_eq!(upd["type"], "update_available");
    assert_eq!(upd["latest_version"], "0.4.0");
    assert_eq!(upd["force"], true); // 0.2.0 < min_supported 0.3.0

    // Up-to-date guest is joined without any push.
    let mut g = connect(addr).await;
    send(
        &mut g,
        json!({"type":"join","room":code,"peer_id":"new-guest","client_version":"0.4.0"}),
    )
    .await;
    let m = recv(&mut g).await;
    assert_eq!(m["type"], "joined");
    assert!(silent(&mut g).await, "up-to-date guest got a push");
}

/// Minimal raw-HTTP client for the `/auth/*` JSON endpoints: sends one
/// `Connection: close` request and returns (status, parsed JSON body).
async fn http_json(addr: SocketAddr, request: &str) -> (u16, Value) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut s = TcpStream::connect(addr).await.unwrap();
    s.write_all(request.as_bytes()).await.unwrap();
    let mut buf = String::new();
    s.read_to_string(&mut buf).await.unwrap();
    let status: u16 = buf
        .split_whitespace()
        .nth(1)
        .and_then(|t| t.parse().ok())
        .unwrap_or_else(|| panic!("bad status line: {buf}"));
    let body = buf.split("\r\n\r\n").nth(1).unwrap_or("");
    let json = if body.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(body).unwrap_or(Value::Null)
    };
    (status, json)
}

fn req_post(path: &str, body: &Value, token: Option<&str>) -> String {
    let auth = token
        .map(|t| format!("Authorization: Bearer {t}\r\n"))
        .unwrap_or_default();
    let payload = body.to_string();
    format!(
        "POST {path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n{auth}\
         Content-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    )
}

fn req_get(path: &str, token: Option<&str>) -> String {
    let auth = token
        .map(|t| format!("Authorization: Bearer {t}\r\n"))
        .unwrap_or_default();
    format!("GET {path} HTTP/1.1\r\nHost: x\r\n{auth}Connection: close\r\n\r\n")
}

fn req_patch(path: &str, body: &Value, token: &str) -> String {
    let payload = body.to_string();
    format!(
        "PATCH {path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n\
         Authorization: Bearer {token}\r\nContent-Length: {}\r\n\
         Connection: close\r\n\r\n{payload}",
        payload.len()
    )
}

/// Server with accounts enabled on a throwaway SQLite file.
async fn start_auth(auth_rate_per_min: u32) -> SocketAddr {
    let unique = format!(
        "lanvoice-auth-test-{}-{}.db",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let path = std::env::temp_dir().join(unique);
    start_with(Config {
        auth_db_path: Some(path.to_string_lossy().into_owned()),
        auth_rate_per_min,
        ..Config::default()
    })
    .await
}

/// Register through the real HTTP endpoint; returns (token, user_id).
async fn register_http(addr: SocketAddr, username: &str, email: &str) -> (String, String) {
    let (status, body) = http_json(
        addr,
        &req_post(
            "/auth/register",
            &json!({
                "username": username,
                "email": email,
                "password": "correct horse battery",
                "display_name": username,
            }),
            None,
        ),
    )
    .await;
    assert_eq!(status, 201, "register {username}: {body}");
    (
        body["token"].as_str().unwrap().to_string(),
        body["user"]["user_id"].as_str().unwrap().to_string(),
    )
}

#[tokio::test]
async fn auth_http_register_login_and_profile_flow() {
    let addr = start_auth(20).await;
    let (token, user_id) = register_http(addr, "alice", "alice@example.co").await;

    // Duplicate username -> 409, wrong password -> 401 (same body shape).
    let (status, _) = http_json(
        addr,
        &req_post(
            "/auth/register",
            &json!({"username":"alice","email":"other@example.co","password":"correct horse battery"}),
            None,
        ),
    )
    .await;
    assert_eq!(status, 409);
    let (status, body) = http_json(
        addr,
        &req_post(
            "/auth/login",
            &json!({"login":"alice","password":"wrong password!"}),
            None,
        ),
    )
    .await;
    assert_eq!(status, 401);
    assert_eq!(body["error"], "invalid credentials");

    // Login by email works and yields a second live session.
    let (status, body) = http_json(
        addr,
        &req_post(
            "/auth/login",
            &json!({"login":"alice@example.co","password":"correct horse battery"}),
            None,
        ),
    )
    .await;
    assert_eq!(status, 200);
    let token2 = body["token"].as_str().unwrap().to_string();
    assert_eq!(body["user"]["user_id"], user_id);

    // Own profile carries the email; the public one must not.
    let (status, me) = http_json(addr, &req_get("/auth/me", Some(&token))).await;
    assert_eq!(status, 200);
    assert_eq!(me["email"], "alice@example.co");
    let (status, public) =
        http_json(addr, &req_get(&format!("/auth/users/{user_id}"), None)).await;
    assert_eq!(status, 200);
    assert_eq!(public["username"], "alice");
    assert!(public.get("email").is_none(), "public profile leaked email: {public}");

    // Avatar metadata triple patches atomically; a half-cleared one is 400.
    let hash = "a".repeat(64);
    let (status, patched) = http_json(
        addr,
        &req_patch(
            "/auth/me",
            &json!({
                "display_name": "Alice L",
                "avatar_hash": hash,
                "avatar_mime": "image/webp",
                "avatar_size": 42000,
            }),
            &token,
        ),
    )
    .await;
    assert_eq!(status, 200, "{patched}");
    assert_eq!(patched["avatar_hash"], hash);
    let (status, _) = http_json(
        addr,
        &req_patch("/auth/me", &json!({"avatar_hash": Value::Null}), &token),
    )
    .await;
    assert_eq!(status, 400);

    // Logout kills only that session; the other token still works.
    let (status, _) = http_json(addr, &req_post("/auth/logout", &json!({}), Some(&token2))).await;
    assert_eq!(status, 200);
    let (status, _) = http_json(addr, &req_get("/auth/me", Some(&token2))).await;
    assert_eq!(status, 401);
    let (status, _) = http_json(addr, &req_get("/auth/me", Some(&token))).await;
    assert_eq!(status, 200);
}

#[tokio::test]
async fn auth_endpoints_are_rate_limited() {
    let addr = start_auth(2).await;
    for i in 0..2 {
        let (status, _) = http_json(
            addr,
            &req_post(
                "/auth/login",
                &json!({"login":"nobody","password":"whatever-pass"}),
                None,
            ),
        )
        .await;
        assert_eq!(status, 401, "attempt {i} should reach the handler");
    }
    let (status, _) = http_json(
        addr,
        &req_post(
            "/auth/login",
            &json!({"login":"nobody","password":"whatever-pass"}),
            None,
        ),
    )
    .await;
    assert_eq!(status, 429);
}

/// Open a socket and register standalone account presence on it.
async fn presence(addr: SocketAddr, user_id: &str, token: &str) -> Ws {
    let mut ws = connect(addr).await;
    send(
        &mut ws,
        json!({"type":"presence","user_id":user_id,"token":token}),
    )
    .await;
    let m = recv(&mut ws).await;
    assert_eq!(m["type"], "presence_ok", "{m}");
    ws
}

#[tokio::test]
async fn presence_avatar_relay_and_failed_join_does_not_leak() {
    let addr = start_auth(20).await;
    let (token_a, id_a) = register_http(addr, "alice", "alice@example.co").await;
    let (token_b, id_b) = register_http(addr, "bob", "bob@example.co").await;
    let hash = "b".repeat(64);

    let mut a = presence(addr, &id_a, &token_a).await;
    let mut b = presence(addr, &id_b, &token_b).await;

    // A asks for B's avatar -> B gets avatar_request with A's verified id.
    send(
        &mut a,
        json!({"type":"avatar_fetch","target_user_id":id_b,"avatar_hash":hash}),
    )
    .await;
    let req = recv(&mut b).await;
    assert_eq!(req["type"], "avatar_request");
    assert_eq!(req["from_user_id"], id_a);
    assert_eq!(req["avatar_hash"], hash);

    // B streams a chunk back; A receives it stamped with B's verified id
    // (a forged from_user_id in the chunk frame is overridden server-side
    // simply because the client frame carries none).
    send(
        &mut b,
        json!({"type":"avatar_chunk","to_user_id":id_a,"avatar_hash":hash,"seq":0,"chunks":1,"data":"data:image/webp;base64,AA=="}),
    )
    .await;
    let chunk = recv(&mut a).await;
    assert_eq!(chunk["type"], "avatar_chunk");
    assert_eq!(chunk["from_user_id"], id_b);
    assert_eq!(chunk["data"], "data:image/webp;base64,AA==");

    // Owner reports missing -> requester is told so.
    send(
        &mut b,
        json!({"type":"avatar_missing","to_user_id":id_a,"avatar_hash":hash}),
    )
    .await;
    let missing = recv(&mut a).await;
    assert_eq!(missing["type"], "avatar_missing");
    assert_eq!(missing["from_user_id"], id_b);

    // Offline target -> avatar_missing straight from the server.
    send(
        &mut a,
        json!({"type":"avatar_fetch","target_user_id":"00000000-0000-4000-8000-000000000000","avatar_hash":hash}),
    )
    .await;
    let missing = recv(&mut a).await;
    assert_eq!(missing["type"], "avatar_missing");

    // A *failed* join (room does not exist) must not register presence:
    // otherwise the leak forwards avatar_fetch to this socket and the
    // requester never gets avatar_missing.
    let (token_c, id_c) = register_http(addr, "carol", "carol@example.co").await;
    let mut c = connect(addr).await;
    send(
        &mut c,
        json!({"type":"join","room":"AAAA-AAAA","peer_id":"carol-1","account_user_id":id_c,"account_token":token_c}),
    )
    .await;
    let err = recv(&mut c).await;
    assert_eq!(err["type"], "error");
    send(
        &mut a,
        json!({"type":"avatar_fetch","target_user_id":id_c,"avatar_hash":hash}),
    )
    .await;
    let missing = recv(&mut a).await;
    assert_eq!(missing["type"], "avatar_missing", "failed join leaked presence");
    assert!(silent(&mut c).await, "leaked presence forwarded a request");

    // The same socket can still establish presence properly afterwards.
    send(
        &mut c,
        json!({"type":"presence","user_id":id_c,"token":token_c}),
    )
    .await;
    let ok = recv(&mut c).await;
    assert_eq!(ok["type"], "presence_ok");
    send(
        &mut a,
        json!({"type":"avatar_fetch","target_user_id":id_c,"avatar_hash":hash}),
    )
    .await;
    let req = recv(&mut c).await;
    assert_eq!(req["type"], "avatar_request");
}

#[tokio::test]
async fn closing_stale_socket_keeps_newer_presence() {
    let addr = start_auth(20).await;
    let (token_a, id_a) = register_http(addr, "alice", "alice@example.co").await;
    let (token_b, id_b) = register_http(addr, "bob", "bob@example.co").await;
    let hash = "c".repeat(64);

    let stale = presence(addr, &id_a, &token_a).await;
    let mut fresh = presence(addr, &id_a, &token_a).await;
    let mut b = presence(addr, &id_b, &token_b).await;

    drop(stale);
    // Give the server a moment to process the stale socket's close.
    tokio::time::sleep(Duration::from_millis(300)).await;

    send(
        &mut b,
        json!({"type":"avatar_fetch","target_user_id":id_a,"avatar_hash":hash}),
    )
    .await;
    let req = recv(&mut fresh).await;
    assert_eq!(req["type"], "avatar_request", "newer socket lost presence");
    let _ = &mut b;
}

#[tokio::test]
async fn epidemic_holder_serves_when_owner_offline() {
    let addr = start_auth(20).await;
    let (token_a, id_a) = register_http(addr, "alice", "alice@example.co").await;
    let (token_b, id_b) = register_http(addr, "bob", "bob@example.co").await;
    let (token_c, id_c) = register_http(addr, "carol", "carol@example.co").await;
    let hash = "d".repeat(64);

    // Only the holder (B) and the requester (C) are online; owner A is not.
    let mut b = presence(addr, &id_b, &token_b).await;
    let mut c = presence(addr, &id_c, &token_c).await;
    let _ = (&token_a, &id_a);

    send(
        &mut b,
        json!({"type":"avatar_have","user_id":id_a,"avatar_hash":hash}),
    )
    .await;
    send(
        &mut c,
        json!({"type":"avatar_fetch","target_user_id":id_a,"avatar_hash":hash}),
    )
    .await;
    let req = recv(&mut b).await;
    assert_eq!(req["type"], "avatar_request");
    assert_eq!(req["from_user_id"], id_c);
    assert_eq!(req["target_user_id"], id_a);

    send(
        &mut b,
        json!({"type":"avatar_chunk","to_user_id":id_c,"avatar_hash":hash,"seq":0,"chunks":1,"data":"data:image/webp;base64,AA=="}),
    )
    .await;
    let chunk = recv(&mut c).await;
    assert_eq!(chunk["type"], "avatar_chunk");
    assert_eq!(chunk["from_user_id"], id_b);

    // Withdrawing the announcement (and owner offline) -> missing again.
    send(
        &mut b,
        json!({"type":"avatar_have_not","user_id":id_a,"avatar_hash":hash}),
    )
    .await;
    send(
        &mut c,
        json!({"type":"avatar_fetch","target_user_id":id_a,"avatar_hash":hash}),
    )
    .await;
    let missing = recv(&mut c).await;
    assert_eq!(missing["type"], "avatar_missing");
}

#[tokio::test]
async fn announced_owner_is_preferred_over_other_holders() {
    let addr = start_auth(20).await;
    let (token_a, id_a) = register_http(addr, "alice", "alice@example.co").await;
    let (token_b, id_b) = register_http(addr, "bob", "bob@example.co").await;
    let (token_c, id_c) = register_http(addr, "carol", "carol@example.co").await;
    let hash = "e".repeat(64);

    let mut a = presence(addr, &id_a, &token_a).await;
    let mut b = presence(addr, &id_b, &token_b).await;
    let mut c = presence(addr, &id_c, &token_c).await;

    // Holder announces first, owner second: fetch must still go to owner.
    send(
        &mut b,
        json!({"type":"avatar_have","user_id":id_a,"avatar_hash":hash}),
    )
    .await;
    send(
        &mut a,
        json!({"type":"avatar_have","user_id":id_a,"avatar_hash":hash}),
    )
    .await;
    send(
        &mut c,
        json!({"type":"avatar_fetch","target_user_id":id_a,"avatar_hash":hash}),
    )
    .await;
    let req = recv(&mut a).await;
    assert_eq!(req["type"], "avatar_request");
    assert_eq!(req["from_user_id"], id_c);
    assert!(silent(&mut b).await, "non-owner holder got the request");
}

#[tokio::test]
async fn avatar_direct_introduces_pair_and_fails_offline() {
    let addr = start_auth(20).await;
    let (token_a, id_a) = register_http(addr, "alice", "alice@example.co").await;
    let (token_b, id_b) = register_http(addr, "bob", "bob@example.co").await;
    let hash = "f".repeat(64);

    let mut a = presence(addr, &id_a, &token_a).await;
    let mut b = presence(addr, &id_b, &token_b).await;

    send(
        &mut a,
        json!({"type":"avatar_direct","to_user_id":id_b,"session_id":"sess-1","avatar_hash":hash}),
    )
    .await;
    let req = recv(&mut b).await;
    assert_eq!(req["type"], "avatar_direct_request");
    assert_eq!(req["from_user_id"], id_a);
    assert_eq!(req["target_user_id"], id_b);
    assert_eq!(req["session_id"], "sess-1");

    // SDP/ICE payloads are forwarded verbatim with the sender stamped.
    send(
        &mut b,
        json!({"type":"avatar_signal","to_user_id":id_a,"session_id":"sess-1","data":{"kind":"offer","sdp":{"type":"offer","sdp":"v=0"}}}),
    )
    .await;
    let offer = recv(&mut a).await;
    assert_eq!(offer["type"], "avatar_signal");
    assert_eq!(offer["from_user_id"], id_b);
    assert_eq!(offer["data"]["kind"], "offer");

    send(
        &mut a,
        json!({"type":"avatar_signal","to_user_id":id_b,"session_id":"sess-1","data":{"kind":"answer","sdp":{"type":"answer","sdp":"v=0"}}}),
    )
    .await;
    let answer = recv(&mut b).await;
    assert_eq!(answer["type"], "avatar_signal");
    assert_eq!(answer["from_user_id"], id_a);
    assert_eq!(answer["data"]["kind"], "answer");

    // Offline peer: both the introduction and a stray signal fail back
    // to the initiator with avatar_direct_failed.
    let offline = "11111111-1111-4111-8111-111111111111";
    send(
        &mut a,
        json!({"type":"avatar_direct","to_user_id":offline,"session_id":"sess-2","avatar_hash":hash}),
    )
    .await;
    let failed = recv(&mut a).await;
    assert_eq!(failed["type"], "avatar_direct_failed");
    assert_eq!(failed["session_id"], "sess-2");

    send(
        &mut a,
        json!({"type":"avatar_signal","to_user_id":offline,"session_id":"sess-3","data":{"kind":"offer"}}),
    )
    .await;
    let failed = recv(&mut a).await;
    assert_eq!(failed["type"], "avatar_direct_failed");
    assert_eq!(failed["session_id"], "sess-3");
}

#[tokio::test]
async fn cors_preflight_answers_options() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let addr = start().await;
    let mut s = TcpStream::connect(addr).await.unwrap();
    s.write_all(
        "OPTIONS /auth/register HTTP/1.1\r\nHost: localhost\r\n\
         Origin: http://tauri.localhost\r\n\
         Access-Control-Request-Method: POST\r\n\
         Access-Control-Request-Headers: content-type,authorization\r\n\
         Connection: close\r\n\r\n"
            .as_bytes(),
    )
    .await
    .unwrap();
    let mut buf = String::new();
    s.read_to_string(&mut buf).await.unwrap();
    let lower = buf.to_lowercase();
    assert!(lower.contains("200"), "preflight status: {buf}");
    assert!(
        lower.contains("access-control-allow-origin"),
        "missing allow-origin: {buf}"
    );
    assert!(
        lower.contains("access-control-allow-headers"),
        "missing allow-headers: {buf}"
    );
}
