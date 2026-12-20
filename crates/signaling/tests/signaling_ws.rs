use std::{net::SocketAddr, time::Duration};

use futures_util::{SinkExt, StreamExt};
use lanvoice_signaling::{app, new_state, normalize_code, Config};
use serde_json::{json, Value};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
    MaybeTlsStream, WebSocketStream,
};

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
    http_get_auth(addr, path, None).await
}

async fn http_get_auth(addr: SocketAddr, path: &str, bearer: Option<&str>) -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut s = TcpStream::connect(addr).await.unwrap();
    let auth = bearer
        .map(|t| format!("Authorization: Bearer {t}\r\n"))
        .unwrap_or_default();
    s.write_all(
        format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n{auth}Connection: close\r\n\r\n")
            .as_bytes(),
    )
    .await
    .unwrap();
    let mut buf = String::new();
    s.read_to_string(&mut buf).await.unwrap();
    buf
}

fn http_body(raw: &str) -> Value {
    let body = raw.split("\r\n\r\n").nth(1).unwrap_or("");
    serde_json::from_str(body).unwrap_or(Value::Null)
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
        json!({"type":"host","peer_id":"host-public","public":true,"name":"Игровая","password_protected":true,"country_code":"ru","peers":3,"client_version":"0.4.1"}),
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
    // Host-reported country is normalized to uppercase ISO alpha-2.
    assert!(page.contains("\"country_code\":\"RU\""), "country missing: {page}");
    assert!(page.contains("\"version\":\"0.4.1\""), "host version missing: {page}");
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

    send(
        &mut h,
        json!({"type":"update","public":true,"name":"Комната","client_version":"0.4.2"}),
    )
    .await;
    let page = eventually(addr, |p| p.contains(&code)).await;
    assert!(page.contains(&code), "published code missing: {page}");
    assert!(page.contains("\"version\":\"0.4.2\""), "version missing: {page}");
    assert!(page.contains("\"peers\":1"), "host-only peers: {page}");

    let _g = guest(addr, &code, "guest-1", &mut h).await;
    let page = eventually(addr, |p| p.contains("\"peers\":2")).await;
    assert!(page.contains("\"peers\":2"), "guest must count: {page}");

    send(&mut h, json!({"type":"update","peers":7})).await;
    let page = eventually(addr, |p| p.contains("\"peers\":7")).await;
    assert!(page.contains("\"peers\":7"), "reported peers: {page}");

    send(&mut h, json!({"type":"update","public":false})).await;
    let page = eventually(addr, |p| !p.contains(&code)).await;
    assert!(!page.contains(&code), "room listed after unpublish: {page}");
}

#[tokio::test]
async fn public_room_icon_can_be_changed_and_removed() {
    let addr = start().await;
    let mut h = connect(addr).await;
    let icon = "data:image/webp;base64,UklGRiIAAABXRUJQ";
    send(&mut h, json!({"type":"host","peer_id":"host-icon","public":true,"room_icon":icon})).await;
    assert_eq!(recv(&mut h).await["type"], "hosted");
    assert!(http_get(addr, "/rooms").await.contains(icon));
    send(&mut h, json!({"type":"update","room_icon":"","name":"cleared"})).await;
    let page = eventually(addr, |p| p.contains("cleared")).await;
    assert!(!page.contains(icon));
    send(&mut h, json!({"type":"update","room_icon":"https://example.org/x","name":"invalid"})).await;
    let page = eventually(addr, |p| p.contains("invalid")).await;
    assert!(!page.contains("example.org"));
}

#[tokio::test]
async fn public_country_code_is_validated_on_update() {
    let addr = start().await;
    let mut h = connect(addr).await;
    send(
        &mut h,
        json!({"type":"host","peer_id":"host-1","public":true,"country_code":"k1"}),
    )
    .await;
    let m = recv(&mut h).await;
    assert_eq!(m["type"], "hosted");
    // Junk codes normalize to '' (no flag), never echoed raw.
    let page = http_get(addr, "/rooms").await;
    assert!(page.contains("\"country_code\":\"\""), "junk country kept: {page}");

    send(&mut h, json!({"type":"update","country_code":" de "})).await;
    let page = eventually(addr, |p| p.contains("\"country_code\":\"DE\"")).await;
    assert!(page.contains("\"country_code\":\"DE\""), "country update missing: {page}");

    send(&mut h, json!({"type":"update","country_code":"XX"})).await;
    let page = eventually(addr, |p| p.contains("\"country_code\":\"\"")).await;
    assert!(page.contains("\"country_code\":\"\""), "XX must clear country: {page}");
}

#[tokio::test]
async fn ping_probe_is_not_a_guest() {
    let cfg = Config {
        max_guests: 1,
        ..Config::default()
    };
    let addr = start_with(cfg).await;
    let mut h = connect(addr).await;
    send(&mut h, json!({"type":"host","peer_id":"host-1","public":true})).await;
    let m = recv(&mut h).await;
    assert_eq!(m["type"], "hosted");
    let code = m["room"].as_str().unwrap().to_string();

    // Hidden probe join: host is told, with probe:true, that this is
    // not a real guest (hosts must neither list nor bridge it).
    let mut probe = connect(addr).await;
    send(
        &mut probe,
        json!({"type":"join","room":code,"peer_id":"probe-1","probe":true}),
    )
    .await;
    let j = recv(&mut probe).await;
    assert_eq!(j["type"], "joined");
    assert_eq!(j["probe"], true);
    let p = recv(&mut h).await;
    assert_eq!(p["type"], "peer_joined");
    assert_eq!(p["peer_id"], "probe-1");
    assert_eq!(p["probe"], true);

    // The probe consumes no guest slot: a real guest still fits the
    // max_guests=1 room, and neither counts the probe as a participant.
    let _g = guest(addr, &code, "guest-1", &mut h).await;
    let page = http_get(addr, "/rooms").await;
    assert!(page.contains("\"peers\":2"), "probe counted as peer: {page}");

    // ICE signaling forwards in both directions for the probe.
    send(
        &mut probe,
        json!({"type":"candidate","to":"host-1","data":{"c":9}}),
    )
    .await;
    let c = recv(&mut h).await;
    assert_eq!(c["type"], "candidate");
    assert_eq!(c["from"], "probe-1");
    assert_eq!(c["data"]["c"], 9);
    send(&mut h, json!({"type":"answer","to":"probe-1","data":{"a":1}})).await;
    let a = recv(&mut probe).await;
    assert_eq!(a["type"], "answer");
    assert_eq!(a["from"], "host-1");

    // Disconnecting reports the probe departure with probe:true.
    drop(probe);
    let left = recv(&mut h).await;
    assert_eq!(left["type"], "peer_left");
    assert_eq!(left["peer_id"], "probe-1");
    assert_eq!(left["probe"], true);
}

async fn eventually<F: Fn(&str) -> bool>(addr: SocketAddr, ok: F) -> String {
    let mut last = String::new();
    for _ in 0..60 {
        last = http_get(addr, "/rooms").await;
        if ok(&last) {
            return last;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    last
}

async fn connect_with_ip(addr: SocketAddr, ip: &str) -> Ws {
    let mut req = format!("ws://{addr}/signal").into_client_request().unwrap();
    req.headers_mut()
        .insert("fly-client-ip", ip.parse().unwrap());
    let (ws, _) = connect_async(req).await.unwrap();
    ws
}

async fn closed_within(ws: &mut Ws, secs: u64) -> bool {
    tokio::time::timeout(Duration::from_secs(secs), async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Text(_))) | Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => {
                    continue
                }
                _ => return,
            }
        }
    })
    .await
    .is_ok()
}

#[tokio::test]
async fn forwarded_ip_header_is_ignored_unless_trusted() {
    let cfg = Config {
        rate_per_min: 2,
        ..Config::default()
    };
    let addr = start_with(cfg).await;
    let mut last = Value::Null;
    for i in 0..4 {
        let mut ws = connect_with_ip(addr, &format!("203.0.113.{i}")).await;
        send(&mut ws, json!({"type":"host","peer_id":format!("h{i}")})).await;
        last = recv(&mut ws).await;
    }
    assert_eq!(last["message"], "rate limited");
}

#[tokio::test]
async fn forwarded_ip_header_is_honoured_when_trusted() {
    let cfg = Config {
        rate_per_min: 2,
        trust_fly_header: true,
        ..Config::default()
    };
    let addr = start_with(cfg).await;
    for i in 0..4 {
        let mut ws = connect_with_ip(addr, &format!("203.0.113.{i}")).await;
        send(&mut ws, json!({"type":"host","peer_id":format!("h{i}")})).await;
        let m = recv(&mut ws).await;
        assert_eq!(m["type"], "hosted");
    }
}

#[tokio::test]
async fn connections_per_ip_are_capped() {
    let cfg = Config {
        max_conns_per_ip: 2,
        ..Config::default()
    };
    let addr = start_with(cfg).await;
    let _a = connect(addr).await;
    let _b = connect(addr).await;
    let third = connect_async(format!("ws://{addr}/signal")).await;
    assert!(third.is_err(), "third connection must be refused");
}

#[tokio::test]
async fn rooms_per_ip_are_capped() {
    let cfg = Config {
        max_rooms_per_ip: 1,
        ..Config::default()
    };
    let addr = start_with(cfg).await;
    let (_h, _) = host(addr, "host-1").await;
    let mut second = connect(addr).await;
    send(&mut second, json!({"type":"host","peer_id":"host-2"})).await;
    let m = recv(&mut second).await;
    assert_eq!(m["message"], "too many rooms");
}

#[tokio::test]
async fn unregistered_sockets_time_out() {
    let cfg = Config {
        register_timeout: Duration::from_millis(300),
        ..Config::default()
    };
    let addr = start_with(cfg).await;
    let mut ws = connect(addr).await;
    assert!(closed_within(&mut ws, 3).await, "idle socket must be closed");
}

#[tokio::test]
async fn message_flood_closes_the_connection() {
    let addr = start().await;
    let mut ws = connect(addr).await;
    for _ in 0..600 {
        if ws
            .send(Message::Text(json!({"type":"candidate","to":"x","data":1}).to_string()))
            .await
            .is_err()
        {
            break;
        }
    }
    assert!(closed_within(&mut ws, 5).await, "flooding socket must be closed");
}

#[tokio::test]
async fn join_page_opens_app_and_is_hardened() {
    let addr = start().await;
    let page = http_get(addr, "/join/k7qx9m2p").await;
    assert!(page.contains("lanvoice://join/K7QX-9M2P"), "got: {page}");
    assert!(page.contains("window.location.href=u"), "got: {page}");
    let lower = page.to_lowercase();
    assert!(lower.contains("referrer-policy: no-referrer"), "got: {page}");
    assert!(lower.contains("content-security-policy"), "got: {page}");
    let bad = http_get(addr, "/join/nope").await;
    assert!(!bad.contains("lanvoice://join/"), "got: {bad}");
}

#[tokio::test]
async fn version_endpoint_reports_configured_guidance() {
    let addr = start_with(Config {
        latest_version: "0.4.0".into(),
        min_supported_version: "0.3.0".into(),
        ..Config::default()
    })
    .await;
    let body = http_get(addr, "/version").await;
    assert!(body.contains("\"latest_version\":\"0.4.0\""), "got: {body}");
    assert!(
        body.contains("\"min_supported_version\":\"0.3.0\""),
        "got: {body}"
    );
    assert!(
        body.contains("github.com/pythbyte/lanvoice/releases/latest"),
        "got: {body}"
    );
    // Unconfigured server: feature off, but the endpoint still answers.
    let addr = start().await;
    let body = http_get(addr, "/version").await;
    assert!(body.contains("\"latest_version\":\"\""), "got: {body}");
}

#[tokio::test]
async fn outdated_clients_get_update_notice() {
    let addr = start_with(Config {
        latest_version: "0.4.0".into(),
        min_supported_version: "0.3.0".into(),
        ..Config::default()
    })
    .await;
    // Host behind latest (but at the minimum): notice without force.
    let mut old = connect(addr).await;
    send(
        &mut old,
        json!({"type":"host","peer_id":"old-host","client_version":"0.3.0"}),
    )
    .await;
    let hosted = recv(&mut old).await;
    assert_eq!(hosted["type"], "hosted");
    let old_code = hosted["room"].as_str().unwrap().to_string();
    let n = recv(&mut old).await;
    assert_eq!(n["type"], "update_available");
    assert_eq!(n["latest_version"], "0.4.0");
    assert_eq!(n["force"], false);
    assert!(
        n["download_url"].as_str().unwrap().contains("releases/latest"),
        "got: {n}"
    );
    // Host on the latest version: only the hosted reply, nothing else.
    let mut cur = connect(addr).await;
    send(
        &mut cur,
        json!({"type":"host","peer_id":"cur-host","client_version":"0.4.0"}),
    )
    .await;
    assert_eq!(recv(&mut cur).await["type"], "hosted");
    assert!(silent(&mut cur).await, "current client must not be notified");
    // Guest below the minimum supported version: forced notice on join.
    let mut g = connect(addr).await;
    send(
        &mut g,
        json!({"type":"join","room":old_code,"peer_id":"g-old","client_version":"0.2.0"}),
    )
    .await;
    assert_eq!(recv(&mut g).await["type"], "joined");
    let n = recv(&mut g).await;
    assert_eq!(n["type"], "update_available");
    assert_eq!(n["force"], true);
}

#[tokio::test]
async fn stats_basic_public_detail_needs_admin_token() {
    let addr = start_with(Config {
        admin_token: "secret123".into(),
        ..Config::default()
    })
    .await;
    let (mut host_ws, code) = host(addr, "stats-host").await;
    let _guest_ws = guest(addr, &code, "stats-guest", &mut host_ws).await;

    // Basic counters: public, no identities.
    let raw = http_get(addr, "/stats").await;
    assert!(raw.contains("200"), "got: {raw}");
    let body = http_body(&raw);
    assert_eq!(body["rooms"], 1);
    assert_eq!(body["guests"], 1);
    assert_eq!(body["public_rooms"], 0);
    assert!(body["connections"].as_u64().unwrap() >= 2, "got: {body}");
    assert!(body.get("rooms_detail").is_none(), "got: {body}");

    // Detail without/with wrong token: forbidden, no room codes leak.
    for token in [None, Some("wrong")] {
        let raw = http_get_auth(addr, "/stats?detail=1", token).await;
        assert!(raw.contains("403"), "token={token:?} got: {raw}");
        assert!(!raw.contains(&code), "code leaked, got: {raw}");
    }

    // Detail with the configured token: rooms + per-IP connections.
    let raw = http_get_auth(addr, "/stats?detail=1", Some("secret123")).await;
    assert!(raw.contains("200"), "got: {raw}");
    let body = http_body(&raw);
    assert_eq!(body["detail"], true);
    let rooms = body["rooms_detail"].as_array().unwrap();
    assert_eq!(rooms.len(), 1);
    assert_eq!(rooms[0]["code"], code);
    assert_eq!(rooms[0]["guests"], 1);
    let per_ip = body["connections_per_ip"].as_array().unwrap();
    assert!(!per_ip.is_empty(), "got: {body}");
    assert!(per_ip[0]["ip"].as_str().unwrap().contains("127.0.0.1"));

    // No token configured at all: detail stays disabled.
    let addr = start().await;
    let raw = http_get_auth(addr, "/stats?detail=1", Some("anything")).await;
    assert!(raw.contains("403"), "got: {raw}");
}
