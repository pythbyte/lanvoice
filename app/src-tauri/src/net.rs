use crate::state::{AppState, HostHandle, NetHandle};
use futures_util::{SinkExt, StreamExt};
use protocol::{Envelope, Message};
use serde::Serialize;
use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State};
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

/// One local interface address a guest can dial to reach this room: the
/// hosted server binds 0.0.0.0, so it answers on every adapter — physical
/// LAN, VPN tunnel, or a VLAN sub-interface of a NIC alike.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct LocalInterfaceAddr {
    pub name: String,
    pub addr: String,
    /// Noise for the invite UI: hypervisor/service adapters, APIPA
    /// (169.254/16, adapter without DHCP) and IPv6 addresses. The UI
    /// collapses these behind a "show all interfaces" toggle instead of
    /// dropping them — a user who really serves guests over one of them
    /// can still reveal and copy it.
    pub hidden: bool,
}

/// Upper bounds on the addresses handed to the invite UI, visible ones
/// first (machines with many hypervisor adapters would otherwise flood
/// it). The primary address counts towards the visible cap.
const MAX_SHAREABLE_LOCAL_ADDRS: usize = 8;
const MAX_HIDDEN_LOCAL_ADDRS: usize = 8;

/// Adapters no guest will ever dial: hypervisor switches/host-only nets,
/// container/WSL bridges, PAN/direct/virtual pseudo-interfaces. Matched
/// against the OS friendly name, case-insensitively.
fn is_service_adapter(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    const SERVICE: [&str; 14] = [
        "vmware",
        "virtualbox",
        "vethernet",
        "hyper-v",
        "default switch",
        "virtual switch",
        "docker",
        "wsl",
        "bluetooth",
        "wi-fi direct",
        "wifi direct",
        "kernel debug",
        "teredo",
        "isatap",
    ];
    SERVICE.iter().any(|k| lower.contains(k))
}

fn is_apipa(ip: &IpAddr) -> bool {
    matches!(ip, IpAddr::V4(v4) if v4.octets()[..2] == [169, 254])
}

/// Sort tier within the visible set: primary first, then VLAN
/// sub-interfaces, then VPN/tunnel adapters, then plain physical ones.
/// Hidden rows sort last regardless.
fn shareable_rank(name: &str, is_primary: bool, hidden: bool) -> u8 {
    if is_primary {
        return 0;
    }
    if hidden {
        return 4;
    }
    let lower = name.to_ascii_lowercase();
    if lower.contains("vlan") || lower.contains("влан") {
        return 1;
    }
    const TUNNEL: [&str; 9] = [
        "vpn",
        "tap",
        "tun",
        "tailscale",
        "zerotier",
        "wireguard",
        "radmin",
        "hamachi",
        "softether",
    ];
    if TUNNEL.iter().any(|k| lower.contains(k)) {
        2
    } else {
        3
    }
}

/// Filter/dedupe interface entries into the addresses worth showing as
/// join targets: loopback/unspecified dropped, IPv6 link-local dropped
/// (it needs a zone index nobody can type), duplicates collapsed. The
/// primary (default-route) address is always visible and first; service
/// adapters, APIPA and IPv6 rows are flagged `hidden` for the UI's
/// "show all" toggle. Visible rows are capped separately from hidden.
fn shareable_local_addrs(
    entries: &[(String, IpAddr)],
    primary: Option<IpAddr>,
) -> Vec<LocalInterfaceAddr> {
    let mut filtered: Vec<(String, IpAddr, bool)> = Vec::new();
    for (name, ip) in entries {
        if ip.is_loopback() || ip.is_unspecified() {
            continue;
        }
        if matches!(ip, IpAddr::V6(v6) if v6.is_unicast_link_local()) {
            continue;
        }
        if filtered.iter().any(|(_, existing, _)| existing == ip) {
            continue;
        }
        let is_primary = primary == Some(*ip);
        let hidden = !is_primary
            && (ip.is_ipv6() || is_apipa(ip) || is_service_adapter(name));
        filtered.push((name.clone(), *ip, hidden));
    }
    filtered.sort_by_key(|(name, ip, hidden)| {
        shareable_rank(name, primary == Some(*ip), *hidden)
    });
    let mut out: Vec<LocalInterfaceAddr> = Vec::new();
    let mut extend_capped = |want_hidden: bool, cap: usize| {
        out.extend(
            filtered
                .iter()
                .filter(|(_, _, hidden)| *hidden == want_hidden)
                .take(cap)
                .map(|(name, ip, hidden)| LocalInterfaceAddr {
                    name: name.clone(),
                    addr: ip.to_string(),
                    hidden: *hidden,
                }),
        );
    };
    extend_capped(false, MAX_SHAREABLE_LOCAL_ADDRS);
    extend_capped(true, MAX_HIDDEN_LOCAL_ADDRS);
    out
}

/// Every shareable local address (see `shareable_local_addrs`), read
/// fresh on each call so a VLAN/VPN adapter brought up after hosting
/// started shows up in the invite dialog without a reconnect.
#[tauri::command]
pub fn local_ips() -> Vec<LocalInterfaceAddr> {
    let mut entries = local_ip_address::list_afinet_netifas().unwrap_or_default();
    let primary = local_ip_address::local_ip().ok();
    if let Some(ip) = primary {
        if !entries.iter().any(|(_, existing)| existing == &ip) {
            entries.push(("local".to_string(), ip));
        }
    }
    shareable_local_addrs(&entries, primary)
}

/// One discovered LanVoice room from a LAN scan.
#[derive(Serialize, Clone)]
pub struct DiscoveredServer {
    pub room_icon: String,
    pub addr: String,
    pub name: String,
    pub password_protected: bool,
    pub peers: usize,
    /// Round-trip of the `/health` probe that verified this server, in
    /// milliseconds — the ping shown in the connect-screen list.
    pub ping_ms: Option<u64>,
    pub version: u64,
    /// Per-process server instance id (empty for servers too old to
    /// advertise one): one server bound to 0.0.0.0 answers on every
    /// interface address, and scanners collapse those to a single entry
    /// by this id instead of listing the room once per address.
    pub instance_id: String,
}

/// Upper bound on distinct /24s a scan will sweep (machines with many
/// virtual adapters / VPN tunnels would otherwise probe for minutes).
const MAX_SCAN_NETWORKS: usize = 8;

/// Virtual/VPN adapters first: a Virtual LAN peer is far more likely to
/// be reachable there than behind a hypervisor switch nobody uses.
fn interface_priority(name: &str) -> u8 {
    let lower = name.to_ascii_lowercase();
    const VIRTUAL: [&str; 17] = [
        "virtual",
        "виртуал",
        "vlan",
        "влан",
        "vpn",
        "tap",
        "tun",
        "tailscale",
        "zerotier",
        "wireguard",
        "radmin",
        "hamachi",
        "softether",
        "hyper-v",
        "vmware",
        "docker",
        "wsl",
    ];
    if VIRTUAL.iter().any(|k| lower.contains(k)) {
        0
    } else {
        1
    }
}

/// Distinct IPv4 /24 prefixes from interface addresses, loopback excluded,
/// virtual adapters first, capped at `MAX_SCAN_NETWORKS`.
fn scan_prefixes(entries: &[(String, IpAddr)]) -> Vec<[u8; 3]> {
    let mut sorted: Vec<(String, IpAddr)> = entries.to_vec();
    sorted.sort_by_key(|(name, _)| interface_priority(name));
    let mut out: Vec<[u8; 3]> = Vec::new();
    for (_, ip) in sorted {
        let IpAddr::V4(v4) = ip else { continue };
        if v4.is_loopback() || v4.is_unspecified() {
            continue;
        }
        let o = v4.octets();
        let prefix = [o[0], o[1], o[2]];
        if !out.contains(&prefix) {
            out.push(prefix);
            if out.len() >= MAX_SCAN_NETWORKS {
                break;
            }
        }
    }
    out
}

fn local_scan_prefixes() -> Vec<[u8; 3]> {
    let mut entries = local_ip_address::list_afinet_netifas().unwrap_or_default();
    if let Ok(ip) = local_ip_address::local_ip() {
        if !entries.iter().any(|(_, existing)| existing == &ip) {
            entries.push(("local".to_string(), ip));
        }
    }
    scan_prefixes(&entries)
}

/// One IPv4 routing-table entry: (destination, mask, metric).
type RouteV4 = (Ipv4Addr, Ipv4Addr, u32);

/// Route-derived scan candidates, for overlay networks where peers are
/// NOT in the scanner's own /24: point-to-point tunnels (Tailscale,
/// WireGuard, …) address every peer as its own /32, and subnet routers
/// advertise the far LAN as a route whose /24 differs from every local
/// interface. The interface-prefix sweep alone can never reach those
/// peers; the routing table already knows their exact addresses.
/// Host routes (/32) contribute their single peer address; subnet
/// routes (/24../31) in not-yet-swept /24s are swept like interface
/// nets. Broader prefixes (default route, a /10 supernet) are skipped
/// — not enumerable, and their peers show up as /32 routes anyway —
/// as are loopback/multicast/broadcast destinations and non-contiguous
/// masks. Capped so a route-heavy machine stays a bounded scan.
const MAX_ROUTE_HOSTS: usize = 512;
const MAX_ROUTE_NETWORKS: usize = 4;

fn route_candidates(routes: &[RouteV4], scanned: &[[u8; 3]]) -> Vec<IpAddr> {
    fn prefix_len(mask: Ipv4Addr) -> Option<u32> {
        let inv = !u32::from(mask);
        // Contiguous mask <=> inverted mask is 2^k - 1 (incl. k=32).
        if inv & inv.wrapping_add(1) != 0 {
            return None;
        }
        Some(u32::from(mask).count_ones())
    }

    let mut sorted: Vec<RouteV4> = routes.to_vec();
    sorted.sort_by_key(|&(_, _, metric)| metric);
    let mut out: Vec<IpAddr> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut swept_networks = 0usize;
    'routes: for (dest, mask, _) in sorted {
        if out.len() >= MAX_ROUTE_HOSTS {
            break;
        }
        if dest.is_loopback()
            || dest.is_unspecified()
            || dest.is_multicast()
            || dest.is_broadcast()
        {
            continue;
        }
        let Some(plen) = prefix_len(mask) else {
            continue;
        };
        if plen == 32 {
            if seen.insert(dest) {
                out.push(IpAddr::V4(dest));
            }
            continue;
        }
        if !(24..32).contains(&plen) {
            continue;
        }
        let network = Ipv4Addr::from(u32::from(dest) & u32::from(mask));
        let [a, b, c, _] = network.octets();
        if scanned.contains(&[a, b, c]) {
            continue; // the interface sweep already covers this /24
        }
        if swept_networks >= MAX_ROUTE_NETWORKS {
            continue;
        }
        swept_networks += 1;
        let broadcast = u32::from(network) | !u32::from(mask);
        for host in (u32::from(network) + 1)..broadcast {
            let ip = Ipv4Addr::from(host);
            if seen.insert(ip) {
                out.push(IpAddr::V4(ip));
                if out.len() >= MAX_ROUTE_HOSTS {
                    break 'routes;
                }
            }
        }
    }
    out
}

/// Every address a scan probes: all hosts of each interface /24, plus
/// the route-derived peers/subnets above, deduplicated.
fn scan_candidates(networks: &[[u8; 3]], routes: &[RouteV4]) -> Vec<IpAddr> {
    let mut out: Vec<IpAddr> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut push = |ip: IpAddr| {
        if seen.insert(ip) {
            out.push(ip);
        }
    };
    for prefix in networks {
        for last in 1u8..=254 {
            push(IpAddr::V4(Ipv4Addr::new(
                prefix[0], prefix[1], prefix[2], last,
            )));
        }
    }
    for ip in route_candidates(routes, networks) {
        push(ip);
    }
    out
}

#[cfg(windows)]
fn local_routes() -> Vec<RouteV4> {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetIpForwardTable, MIB_IPFORWARDTABLE,
    };
    unsafe {
        let mut size: u32 = 0;
        GetIpForwardTable(std::ptr::null_mut(), &mut size, 0);
        if size == 0 {
            return Vec::new();
        }
        // u32 buffer keeps the table pointer 4-byte aligned.
        let words = (size as usize).div_ceil(4);
        let mut buf = vec![0u32; words];
        let table = buf.as_mut_ptr() as *mut MIB_IPFORWARDTABLE;
        size = (words * 4) as u32;
        if GetIpForwardTable(table, &mut size, 0) != 0 {
            return Vec::new();
        }
        let rows = std::slice::from_raw_parts(
            (*table).table.as_ptr(),
            (*table).dwNumEntries as usize,
        );
        // dwForwardDest/Mask hold the address bytes in network order;
        // to_ne_bytes reproduces that byte sequence on any endian.
        rows.iter()
            .map(|r| {
                (
                    Ipv4Addr::from(r.dwForwardDest.to_ne_bytes()),
                    Ipv4Addr::from(r.dwForwardMask.to_ne_bytes()),
                    r.dwForwardMetric1,
                )
            })
            .collect()
    }
}

#[cfg(not(windows))]
fn local_routes() -> Vec<RouteV4> {
    Vec::new()
}

/// One shallow `GET /health` probe; verifies a candidate (from either the
/// UDP announcement or the port-7777 fallback sweep) really is a LanVoice
/// signaling server on `port`.
async fn probe_health(
    client: &reqwest::Client,
    ip: IpAddr,
    port: u16,
    probe_timeout: Duration,
) -> Option<DiscoveredServer> {
    let url = format!("http://{ip}:{port}/health");
    let started = std::time::Instant::now();
    let resp = match timeout(probe_timeout, client.get(&url).send()).await {
        Ok(Ok(resp)) if resp.status().is_success() => resp,
        _ => return None,
    };
    // Headers arrived: TCP connect + HTTP round-trip to this host is
    // the value the server list shows as its ping.
    let ping_ms = Some(started.elapsed().as_millis() as u64);
    let text = match timeout(probe_timeout, resp.text()).await {
        Ok(Ok(text)) => text,
        _ => return None,
    };
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    if value.get("app").and_then(|v| v.as_str()) != Some("lanvoice") {
        return None;
    }
    Some(DiscoveredServer {
        room_icon: value
            .get("room_icon")
            .and_then(|v| v.as_str())
            .filter(|v| v.len() <= 4096)
            .unwrap_or_default()
            .to_string(),
        addr: format!("{ip}:{port}"),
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
        ping_ms,
        version: value.get("version").and_then(|v| v.as_u64()).unwrap_or(0),
        instance_id: value
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
    })
}

/// Identity used to collapse scan results: the server instance id when
/// advertised, otherwise the concrete address (older servers).
fn server_dedupe_key(server: &DiscoveredServer) -> String {
    if server.instance_id.is_empty() {
        server.addr.clone()
    } else {
        format!("id:{}", server.instance_id)
    }
}

/// Preference between several addresses of the same server: the address in
/// the earliest-scanned /24 wins (scan order is virtual/VPN adapters first,
/// then physical), unlisted prefixes last.
fn server_rank(addr: &str, networks: &[[u8; 3]]) -> usize {
    let Some((ip, _port)) = addr.rsplit_once(':') else {
        return usize::MAX;
    };
    let Ok(v4) = ip.parse::<std::net::Ipv4Addr>() else {
        return usize::MAX;
    };
    let o = v4.octets();
    networks
        .iter()
        .position(|p| *p == [o[0], o[1], o[2]])
        .unwrap_or(usize::MAX)
}

/// Collapse possibly several addresses of each server into one entry
/// (best-ranked address kept), sorted by that rank.
fn dedupe_servers(
    servers: Vec<DiscoveredServer>,
    networks: &[[u8; 3]],
) -> Vec<DiscoveredServer> {
    let mut out: Vec<DiscoveredServer> = Vec::new();
    for server in servers {
        let key = server_dedupe_key(&server);
        match out.iter_mut().find(|e| server_dedupe_key(e) == key) {
            Some(existing) => {
                if server_rank(&server.addr, networks) < server_rank(&existing.addr, networks) {
                    *existing = server;
                }
            }
            None => out.push(server),
        }
    }
    out.sort_by_key(|s| server_rank(&s.addr, networks));
    out
}

/// Discover LanVoice rooms on every local /24 (physical and virtual
/// adapters — the latter is what makes discovery work over a Virtual
/// LAN), plus the peers a routing table knows about: point-to-point
/// tunnels (Tailscale/WireGuard) put every peer in its own /32 outside
/// the local /24, and subnet routers advertise far-side LANs as routes
/// — both are picked up from the IPv4 routing table (see
/// `route_candidates`). Phase 1 sends a UDP discovery query to each
/// candidate host; a current server answers with its *actual*
/// signaling port, so hosted rooms are found on any port, then the answer is verified via
/// `/health`. Phase 2 falls back to probing `/health` on the default
/// port 7777 for older servers without UDP discovery (or blocked UDP).
/// Found rooms are emitted live as `lan-found` events and also returned.
#[tauri::command]
pub async fn scan_lan(app: AppHandle) -> Result<Vec<DiscoveredServer>, String> {
    use futures_util::{stream, StreamExt};

    const SCAN_PORT: u16 = 7777;

    let networks = local_scan_prefixes();
    let candidates = scan_candidates(&networks, &local_routes());
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let (probe_timeout, concurrency) = if candidates.len() <= 254 {
        (Duration::from_millis(600), 32)
    } else if candidates.len() <= 1016 {
        (Duration::from_millis(400), 48)
    } else {
        (Duration::from_millis(300), 64)
    };
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(probe_timeout)
        .build()
        .map_err(|e| e.to_string())?;

    let found: std::sync::Mutex<Vec<DiscoveredServer>> = std::sync::Mutex::new(Vec::new());
    let emitted: std::sync::Mutex<std::collections::HashSet<String>> =
        std::sync::Mutex::new(std::collections::HashSet::new());

    let publish = |servers: Vec<DiscoveredServer>| {
        for server in dedupe_servers(servers, &networks) {
            let key = server_dedupe_key(&server);
            if !emitted.lock().unwrap().insert(key) {
                continue;
            }
            let _ = app.emit_to("main", "lan-found", server.clone());
            found.lock().unwrap().push(server);
        }
    };

    let phase1 = async {
        let mut udp_hits: Vec<(IpAddr, u16)> = Vec::new();
        if let Ok(socket) = UdpSocket::bind("0.0.0.0:0").await {
            for ip in &candidates {
                let _ = socket
                    .send_to(server::DISCOVERY_QUERY, (*ip, server::DISCOVERY_PORT))
                    .await;
            }
            let collect_for =
                Duration::from_millis(if candidates.len() > 1016 { 2000 } else { 1500 });
            let deadline = std::time::Instant::now() + collect_for;
            let mut seen: std::collections::HashSet<(IpAddr, u16)> =
                std::collections::HashSet::new();
            let mut buf = [0u8; 2048];
            while std::time::Instant::now() < deadline {
                match timeout(Duration::from_millis(100), socket.recv_from(&mut buf)).await {
                    Ok(Ok((n, sender))) => {
                        let IpAddr::V4(source_ip) = sender.ip() else {
                            continue;
                        };
                        let Ok(value) = serde_json::from_slice::<serde_json::Value>(&buf[..n])
                        else {
                            continue;
                        };
                        if value.get("app").and_then(|v| v.as_str()) != Some("lanvoice") {
                            continue;
                        }
                        let port = value.get("tcp_port").and_then(|v| v.as_u64()).unwrap_or(0);
                        if !(1..=65535).contains(&port) {
                            continue;
                        }
                        let hit = (IpAddr::V4(source_ip), port as u16);
                        if seen.insert(hit) {
                            udp_hits.push(hit);
                        }
                    }
                    _ => continue,
                }
            }
        }
        let servers: Vec<DiscoveredServer> = stream::iter(udp_hits)
            .map(|(ip, port)| {
                let client = client.clone();
                async move { probe_health(&client, ip, port, probe_timeout).await }
            })
            .buffer_unordered(8)
            .filter_map(|r| async move { r })
            .collect()
            .await;
        publish(servers);
    };

    let phase2 = async {
        let swept: Vec<DiscoveredServer> = stream::iter(candidates.clone())
            .map(|ip| {
                let client = client.clone();
                async move { probe_health(&client, ip, SCAN_PORT, probe_timeout).await }
            })
            .buffer_unordered(concurrency)
            .filter_map(|r| async move { r })
            .collect()
            .await;
        swept
    };

    let (_, swept) = tokio::join!(phase1, phase2);
    publish(swept);
    Ok(found.into_inner().unwrap())
}

#[tauri::command]
pub async fn host_start(
    app: AppHandle,
    state: State<'_, AppState>,
    port: u16,
    password: Option<String>,
    name: Option<String>,
    client_id: Option<String>,
    channels: Option<Vec<protocol::ChannelInfo>>,
    icon: Option<String>,
) -> Result<u16, String> {
    if state.host.lock().unwrap().is_some() {
        return Err("Сервер уже запущен".into());
    }
    let listener = server::bind(SocketAddr::from(([0, 0, 0, 0], port)))
        .await
        .map_err(|e| format!("Не удалось занять порт {port}: {e}"))?;
    let bound = listener.local_addr().map_err(|e| e.to_string())?.port();
    let (tx, rx) = oneshot::channel::<()>();
    let id = state.host_seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    *state.host.lock().unwrap() = Some(HostHandle { id, _stop: tx });
    tauri::async_runtime::spawn(async move {
        // The launching client's stable id designates the room admin:
        // only a peer whose Hello carries it gets admin — connecting
        // first (or staying longest) confers nothing.
        let _ = server::serve_with_channels(
            listener,
            password,
            name,
            client_id,
            channels.unwrap_or_default(),
            icon,
            async move {
                let _ = rx.await;
            },
        )
        .await;
        let state = app.state::<AppState>();
        let mut host = state.host.lock().unwrap();
        if host.as_ref().map(|h| h.id) == Some(id) {
            host.take();
        }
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
    avatar: Option<String>,
    about: Option<String>,
    color: Option<String>,
    client_id: String,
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
    // and still HTTPS with certificate pinning). Password rooms answer the
    // first Hello with a Challenge; the frontend replies with an HMAC proof.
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
        proof: None,
        avatar,
        about: about.unwrap_or_default(),
        color: color.unwrap_or_default(),
        client_id,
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
                        let _ = app.emit_to("main", "net-msg", NetMsg { generation, text });
                    }
                    Ok(Some(Ok(Wire::Close(_)))) | Ok(Some(Err(_))) | Ok(None) | Err(_) => break,
                    Ok(Some(Ok(_))) => {}
                },
                _ = &mut stop_rx => break,
            }
        }
        let _ = app.emit_to("main", "net-closed", generation);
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

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, ip: &str) -> (String, IpAddr) {
        (name.to_string(), ip.parse().unwrap())
    }

    #[test]
    fn scan_prefixes_dedupe_and_skip_loopback() {
        let entries = vec![
            entry("Ethernet", "192.168.1.10"),
            entry("Wi-Fi", "192.168.1.11"),
            entry("Loopback", "127.0.0.1"),
            entry("Ethernet 2", "10.0.0.5"),
        ];
        assert_eq!(scan_prefixes(&entries), vec![[192, 168, 1], [10, 0, 0]]);
    }

    #[test]
    fn scan_prefixes_prioritize_virtual_adapters() {
        let entries = vec![
            entry("Ethernet", "192.168.1.10"),
            entry("ZeroTier One", "172.31.7.9"),
            entry("VMware Network Adapter", "192.168.56.1"),
        ];
        let prefixes = scan_prefixes(&entries);
        assert_eq!(prefixes[0], [172, 31, 7]);
        assert_eq!(prefixes[1], [192, 168, 56]);
        assert_eq!(prefixes[2], [192, 168, 1]);
    }

    #[test]
    fn shareable_local_addrs_primary_first_then_vlan_before_physical() {
        // Primary (default-route) LAN address first; the VLAN sub-interface
        // must jump ahead of the second physical adapter even though it was
        // enumerated after it, VPN tunnels between them. Loopback, IPv6
        // link-local and the duplicate of the primary are dropped outright;
        // hypervisor/Bluetooth adapters, APIPA and IPv6 rows come back
        // flagged hidden (behind the UI's "show all" toggle), after every
        // visible row.
        let entries = vec![
            entry("Ethernet", "192.168.1.10"),
            entry("Ethernet 2", "10.0.0.5"),
            entry("VLAN 20", "10.20.0.5"),
            entry("Tailscale", "100.64.0.1"),
            entry("vEthernet (Default Switch)", "172.22.192.1"),
            entry("Bluetooth PAN", "169.254.78.158"),
            entry("Ethernet", "fd00::5"),
            entry("Loopback Pseudo-Interface", "127.0.0.1"),
            entry("Ethernet", "192.168.1.10"),
            entry("Ethernet", "fe80::1"),
        ];
        let primary: IpAddr = "192.168.1.10".parse().unwrap();
        let out = shareable_local_addrs(&entries, Some(primary));
        let visible: Vec<&str> = out
            .iter()
            .filter(|a| !a.hidden)
            .map(|a| a.addr.as_str())
            .collect();
        assert_eq!(
            visible,
            vec!["192.168.1.10", "10.20.0.5", "100.64.0.1", "10.0.0.5"]
        );
        assert_eq!(out[1].name, "VLAN 20");
        assert_eq!(interface_priority("VLAN 20"), 0);
        // Every hidden row trails the visible block.
        assert!(out[..visible.len()].iter().all(|a| !a.hidden));
        let hidden: Vec<&str> = out
            .iter()
            .filter(|a| a.hidden)
            .map(|a| a.addr.as_str())
            .collect();
        assert_eq!(hidden, vec!["172.22.192.1", "169.254.78.158", "fd00::5"]);
        assert!(is_service_adapter("vEthernet (WSL (Hyper-V firewall))"));
        assert!(is_service_adapter("VMware Network Adapter VMnet8"));
        assert!(!is_service_adapter("VLAN 20"));
        assert!(!is_service_adapter("Tailscale"));
    }

    #[test]
    fn shareable_local_addrs_are_capped() {
        let entries: Vec<(String, IpAddr)> = (0..12u8)
            .map(|i| entry("Ethernet", &format!("10.0.{i}.5")))
            .collect();
        assert_eq!(
            shareable_local_addrs(&entries, None).len(),
            MAX_SHAREABLE_LOCAL_ADDRS
        );
    }

    fn found(addr: &str, instance_id: &str) -> DiscoveredServer {
        DiscoveredServer {
            addr: addr.to_string(),
            room_icon: String::new(),
            name: "LanVoice".to_string(),
            password_protected: false,
            peers: 0,
            ping_ms: None,
            version: 2,
            instance_id: instance_id.to_string(),
        }
    }

    #[test]
    fn dedupe_servers_collapses_interfaces_of_one_instance() {
        // Virtual prefix scanned first: the VPN address of the same server
        // must win over its physical-LAN address, and appear only once.
        let networks = vec![[10, 8, 0], [192, 168, 1]];
        let servers = vec![
            found("192.168.1.20:7777", "srv-1"),
            found("10.8.0.20:7777", "srv-1"),
            found("192.168.1.21:7777", "srv-1"),
            found("192.168.1.30:7777", "srv-2"),
            // Older server without an instance id: keyed by address.
            found("192.168.1.40:7777", ""),
            found("192.168.1.40:7777", ""),
        ];
        let out = dedupe_servers(servers, &networks);
        let addrs: Vec<&str> = out.iter().map(|s| s.addr.as_str()).collect();
        assert_eq!(
            addrs,
            vec!["10.8.0.20:7777", "192.168.1.30:7777", "192.168.1.40:7777"]
        );
    }

    #[test]
    fn scan_prefixes_cap_at_max_networks() {
        let entries: Vec<(String, IpAddr)> = (0..12u8)
            .map(|i| entry("Ethernet", &format!("10.0.{i}.5")))
            .collect();
        assert_eq!(scan_prefixes(&entries).len(), MAX_SCAN_NETWORKS);
    }

    fn route(dest: &str, mask: &str, metric: u32) -> RouteV4 {
        (dest.parse().unwrap(), mask.parse().unwrap(), metric)
    }

    fn v4(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn route_candidates_include_tunnel_peer_host_routes() {
        // Tailscale-style: the peer is a /32 route in a /24 nobody
        // scanned; a far-side LAN arrives as its own /24 route; the
        // already-swept LAN /24 must not be swept twice.
        let routes = vec![
            route("192.168.1.0", "255.255.255.0", 10),
            route("100.90.1.2", "255.255.255.255", 5),
            route("10.8.0.0", "255.255.255.0", 20),
        ];
        let out = route_candidates(&routes, &[[192, 168, 1]]);
        assert!(out.contains(&v4("100.90.1.2")), "peer host route: {out:?}");
        assert!(out.contains(&v4("10.8.0.1")));
        assert!(out.contains(&v4("10.8.0.254")));
        assert!(!out.contains(&v4("10.8.0.0")), "network address swept");
        assert!(!out.contains(&v4("10.8.0.255")), "broadcast swept");
        assert!(!out.contains(&v4("192.168.1.20")), "scanned /24 re-swept");
    }

    #[test]
    fn route_candidates_skip_supernets_and_invalid_masks() {
        let routes = vec![
            route("0.0.0.0", "0.0.0.0", 1),
            route("10.0.0.0", "255.0.0.0", 1),
            route("100.64.0.0", "255.192.0.0", 1),
            route("172.16.0.0", "255.0.255.0", 1),
            route("127.0.0.1", "255.255.255.255", 1),
        ];
        assert!(route_candidates(&routes, &[]).is_empty());
    }

    #[test]
    fn scan_candidates_dedupe_route_hosts_against_sweep() {
        let routes = vec![route("192.168.1.20", "255.255.255.255", 1)];
        let out = scan_candidates(&[[192, 168, 1]], &routes);
        assert_eq!(out.len(), 254);
        assert_eq!(
            out.iter().filter(|&&ip| ip == v4("192.168.1.20")).count(),
            1
        );
    }

    #[cfg(windows)]
    #[test]
    fn local_routes_reads_windows_forward_table() {
        // The loopback route is always present; its 127.0.0.0/8 form
        // also pins the network-byte-order decoding of dest/mask.
        let routes = local_routes();
        assert!(
            routes
                .iter()
                .any(|(d, m, _)| *d == Ipv4Addr::new(127, 0, 0, 0) && *m == Ipv4Addr::new(255, 0, 0, 0)),
            "loopback route not found in {routes:?}"
        );
    }

    #[test]
    fn route_candidates_are_capped() {
        let routes: Vec<RouteV4> = (0..600u32)
            .map(|i| {
                route(
                    &format!("100.64.{}.{}", i / 250, i % 250 + 1),
                    "255.255.255.255",
                    1,
                )
            })
            .collect();
        assert_eq!(route_candidates(&routes, &[]).len(), MAX_ROUTE_HOSTS);
    }
}
