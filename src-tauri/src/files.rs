use crate::state::{AppState, FileServerInfo, Files, SharedFile};
use axum::{
    extract::{Path as UrlPath, Request, State as AxState},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use protocol::FileOffer;
use serde::Serialize;
use std::{
    collections::HashMap,
    net::IpAddr,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::{io::AsyncWriteExt, net::TcpListener, time::timeout};
use tower::ServiceExt;
use tower_http::services::ServeFile;

/// How long a shared-file URL stays valid.
const TOKEN_TTL: Duration = Duration::from_secs(30 * 60);
/// Upper bound on simultaneously shared files; oldest are evicted beyond it.
const MAX_SHARES: usize = 256;
/// Hard cap on one download, enforced while streaming (not just from headers).
const MAX_DOWNLOAD_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
/// Abort if the peer sends nothing for this long mid-download.
const CHUNK_IDLE_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Serialize, Clone)]
struct Progress {
    id: String,
    received: u64,
    total: u64,
}

#[derive(Serialize, Clone)]
struct Done {
    id: String,
    path: String,
}

#[derive(Serialize, Clone)]
struct Failed {
    id: String,
    message: String,
}

fn prune_expired(files: &mut HashMap<String, SharedFile>, now: Instant) {
    files.retain(|_, f| f.expires_at > now);
}

async fn serve_file(
    AxState(files): AxState<Files>,
    UrlPath(token): UrlPath<String>,
    req: Request,
) -> Response {
    let path = {
        let mut guard = files.lock().unwrap();
        match guard.get(&token) {
            Some(shared) if shared.expires_at > Instant::now() => Some(shared.path.clone()),
            Some(_) => {
                guard.remove(&token);
                None
            }
            None => None,
        }
    };
    match path {
        Some(path) => ServeFile::new(path).oneshot(req).await.into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn ensure_server(state: &AppState) -> Result<(u16, String), String> {
    let info = state
        .file_server
        .get_or_try_init(|| async {
            let mut sans = server::default_sans();
            if let Some(ip) = *state.lan_ip.lock().unwrap() {
                let s = ip.to_string();
                if !sans.contains(&s) {
                    sans.push(s);
                }
            }
            let generated = server::generate_self_signed(&sans)?;
            let listener = TcpListener::bind("0.0.0.0:0")
                .await
                .map_err(|e| e.to_string())?;
            let port = listener.local_addr().map_err(|e| e.to_string())?.port();
            let app = Router::new()
                .route("/f/:token", get(serve_file))
                .with_state(state.files.clone());
            let tls = generated.tls;
            tauri::async_runtime::spawn(async move {
                let _ = server::serve_router_tls(listener, app, &tls).await;
            });
            Ok::<FileServerInfo, String>(FileServerInfo {
                port,
                fingerprint: generated.fingerprint,
            })
        })
        .await?;
    Ok((info.port, info.fingerprint.clone()))
}

#[tauri::command]
pub async fn share_file(state: State<'_, AppState>, path: String) -> Result<FileOffer, String> {
    let ip = {
        let guard = state.lan_ip.lock().unwrap();
        *guard
    };
    let ip = ip.ok_or_else(|| "Нет соединения".to_string())?;
    let meta = tokio::fs::metadata(&path)
        .await
        .map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Это не файл".into());
    }
    let name = Path::new(&path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let (port, fingerprint) = ensure_server(&state).await?;
    let token = uuid::Uuid::new_v4().simple().to_string();
    {
        let mut files = state.files.lock().unwrap();
        let now = Instant::now();
        prune_expired(&mut files, now);
        if files.len() >= MAX_SHARES {
            // Evict the token that expires soonest.
            if let Some(oldest) = files
                .iter()
                .min_by_key(|(_, f)| f.expires_at)
                .map(|(k, _)| k.clone())
            {
                files.remove(&oldest);
            }
        }
        files.insert(
            token.clone(),
            SharedFile {
                path: PathBuf::from(&path),
                expires_at: now + TOKEN_TTL,
            },
        );
    }
    Ok(FileOffer {
        id: token.clone(),
        from: String::new(),
        name,
        size: meta.len(),
        url: if ip.is_ipv6() {
            format!("https://[{ip}]:{port}/f/{token}")
        } else {
            format!("https://{ip}:{port}/f/{token}")
        },
        fingerprint,
    })
}

#[tauri::command]
pub fn revoke_file(state: State<'_, AppState>, id: String) {
    state.files.lock().unwrap().remove(&id);
}

/// Make a peer-supplied file name safe to create on this filesystem:
/// strip path components, replace characters that are invalid or special
/// on Windows (`:` would otherwise-address an NTFS alternate data stream),
/// trim trailing dots/spaces, and defuse reserved device names.
fn clean_filename(name: &str) -> String {
    let base = Path::new(name)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let mut cleaned: String = base
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
                || (c as u32) < 0x20
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    while cleaned.ends_with('.') || cleaned.ends_with(' ') {
        cleaned.pop();
    }
    if cleaned.is_empty() || cleaned.chars().all(|c| c == '.') {
        return "file".into();
    }
    if cleaned.len() > 200 {
        cleaned.truncate(200);
    }
    let stem = cleaned.split('.').next().unwrap_or("");
    let upper = stem.to_ascii_uppercase();
    let reserved = matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper[3..].chars().all(|c| ('1'..='9').contains(&c)));
    if reserved {
        cleaned = format!("_{cleaned}");
    }
    cleaned
}

fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let clean = clean_filename(name);
    let mut path = dir.join(&clean);
    let stem = Path::new(&clean)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let ext = Path::new(&clean)
        .extension()
        .map(|e| e.to_string_lossy().into_owned());
    let mut n = 1;
    while path.exists() {
        let candidate = match &ext {
            Some(e) => format!("{stem} ({n}).{e}"),
            None => format!("{stem} ({n})"),
        };
        path = dir.join(candidate);
        n += 1;
    }
    path
}

/// Only loopback/private/link-local destinations are legitimate file-share
/// endpoints (peers are on the same LAN). Hostnames are rejected outright:
/// the app only ever generates IP-literal URLs, and a hostname could resolve
/// (or be rebound) to somewhere unexpected.
fn is_allowed_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || (o[0] == 169 && o[1] == 254) // link-local
                || (o[0] == 100 && (64..=127).contains(&o[1])) // CGNAT (e.g. Tailscale)
        }
        IpAddr::V6(v6) => {
            v6.is_loopback() || v6.is_unique_local() || (v6.segments()[0] & 0xffc0) == 0xfe80
            // link-local fe80::/10
        }
    }
}

struct ParsedDownload {
    url: reqwest::Url,
    fingerprint: String,
}

/// A peer-supplied offer URL must look exactly like one our own file server
/// produces: `https://<literal private/loopback IP>:<port>/f/<32 hex token>`,
/// with a valid certificate fingerprint to pin. Anything else is refused
/// before a single byte is requested.
fn validate_download_url(url: &str, fingerprint: &str) -> Result<ParsedDownload, String> {
    let fingerprint = crate::tls::normalize_fingerprint(fingerprint)
        .ok_or_else(|| "Отсутствует или некорректный отпечаток сертификата файла".to_string())?;
    let parsed = reqwest::Url::parse(url).map_err(|_| "Некорректный адрес файла".to_string())?;
    if parsed.scheme() != "https" {
        return Err("Скачивание разрешено только по HTTPS".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Адрес файла содержит учётные данные".into());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("Некорректный адрес файла".into());
    }
    if parsed.port().is_none() {
        return Err("В адресе файла не указан порт".into());
    }
    let host_raw = parsed.host_str().unwrap_or_default();
    let host = host_raw.trim_start_matches('[').trim_end_matches(']');
    let ip: IpAddr = host
        .parse()
        .map_err(|_| "Адрес файла должен быть IP-адресом из локальной сети".to_string())?;
    if !is_allowed_ip(ip) {
        return Err("Адрес файла вне локальной сети".into());
    }
    let mut segments = parsed.path_segments().ok_or("Некорректный адрес файла")?;
    let first = segments.next().unwrap_or_default();
    let token = segments.next().unwrap_or_default();
    if first != "f"
        || segments.next().is_some()
        || token.len() != 32
        || !token
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    {
        return Err("Некорректный адрес файла".into());
    }
    Ok(ParsedDownload {
        url: parsed,
        fingerprint,
    })
}

async fn stream_to(
    app: &AppHandle,
    id: &str,
    parsed: &ParsedDownload,
    dir: &Path,
    name: &str,
) -> Result<PathBuf, String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .use_preconfigured_tls((*crate::tls::client_config(&parsed.fingerprint)?).clone())
        .build()
        .map_err(|e| e.to_string())?;
    let response = timeout(HEADER_TIMEOUT, client.get(parsed.url.clone()).send())
        .await
        .map_err(|_| "Таймаут подключения к пиру".to_string())?
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("Сервер ответил {}", response.status()));
    }
    let total = response.content_length().unwrap_or(0);
    if total > MAX_DOWNLOAD_BYTES {
        return Err("Файл превышает допустимый размер".into());
    }

    // Download into a temporary file first; the destination is only replaced
    // after the body is complete and verified.
    let temp = dir.join(format!(".lanvoice-{}.part", uuid::Uuid::new_v4().simple()));
    let received = match download_body(app, id, response, &temp, total).await {
        Ok(received) => received,
        Err(message) => {
            let _ = tokio::fs::remove_file(&temp).await;
            return Err(message);
        }
    };
    if total > 0 && received != total {
        let _ = tokio::fs::remove_file(&temp).await;
        return Err("Неполная загрузка: размер не совпал с объявленным".into());
    }
    for _ in 0..16 {
        let target = unique_path(dir, name);
        match tokio::fs::rename(&temp, &target).await {
            Ok(()) => return Ok(target),
            Err(_) if target.exists() => continue,
            Err(e) => {
                let _ = tokio::fs::remove_file(&temp).await;
                return Err(e.to_string());
            }
        }
    }
    let _ = tokio::fs::remove_file(&temp).await;
    Err("Не удалось сохранить файл".into())
}

async fn download_body(
    app: &AppHandle,
    id: &str,
    mut response: reqwest::Response,
    temp: &Path,
    total: u64,
) -> Result<u64, String> {
    let mut file = tokio::fs::File::create(temp)
        .await
        .map_err(|e| e.to_string())?;
    let mut received = 0u64;
    let mut last = Instant::now();
    loop {
        let chunk = match timeout(CHUNK_IDLE_TIMEOUT, response.chunk()).await {
            Err(_) => return Err("Таймаут: пир перестал отвечать".into()),
            Ok(Ok(Some(chunk))) => chunk,
            Ok(Ok(None)) => break,
            Ok(Err(e)) => return Err(e.to_string()),
        };
        received += chunk.len() as u64;
        if received > MAX_DOWNLOAD_BYTES {
            return Err("Файл превышает допустимый размер".into());
        }
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        if last.elapsed() >= Duration::from_millis(100) {
            last = Instant::now();
            let _ = app.emit(
                "file-progress",
                Progress {
                    id: id.to_string(),
                    received,
                    total,
                },
            );
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;
    file.sync_all().await.map_err(|e| e.to_string())?;
    let _ = app.emit(
        "file-progress",
        Progress {
            id: id.to_string(),
            received,
            total: received,
        },
    );
    Ok(received)
}

/// Remove `.part` leftovers from downloads interrupted more than a day ago.
/// (Fresh ones may belong to parallel downloads still in progress.)
async fn cleanup_stale_parts(dir: &Path) {
    let Ok(mut rd) = tokio::fs::read_dir(dir).await else {
        return;
    };
    let cutoff = std::time::SystemTime::now() - Duration::from_secs(24 * 60 * 60);
    while let Ok(Some(entry)) = rd.next_entry().await {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(".lanvoice-") || !name.ends_with(".part") {
            continue;
        }
        let stale = entry
            .metadata()
            .await
            .and_then(|m| m.modified())
            .map(|t| t < cutoff)
            .unwrap_or(false);
        if stale {
            let _ = tokio::fs::remove_file(entry.path()).await;
        }
    }
}

async fn download_inner(
    app: &AppHandle,
    id: &str,
    url: &str,
    name: &str,
    fingerprint: &str,
) -> Result<String, String> {
    let parsed = validate_download_url(url, fingerprint)?;
    let dir = app
        .path()
        .download_dir()
        .map_err(|e| e.to_string())?
        .join("LanVoice");
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    cleanup_stale_parts(&dir).await;
    let target = stream_to(app, id, &parsed, &dir, name).await?;
    Ok(target.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn download_file(
    app: AppHandle,
    id: String,
    url: String,
    name: String,
    fingerprint: String,
) -> Result<String, String> {
    // Every failure path emits file-error so the UI transfer never sticks in
    // the "downloading" state (validation and setup errors included).
    match download_inner(&app, &id, &url, &name, &fingerprint).await {
        Ok(path) => {
            let _ = app.emit(
                "file-done",
                Done {
                    id,
                    path: path.clone(),
                },
            );
            Ok(path)
        }
        Err(message) => {
            let _ = app.emit(
                "file-error",
                Failed {
                    id,
                    message: message.clone(),
                },
            );
            Err(message)
        }
    }
}

#[tauri::command]
pub fn reveal_file(path: String) {
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("explorer")
            .args(["/select,", &path])
            .spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = path;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{Ipv4Addr, Ipv6Addr};

    const FP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn good_url() -> String {
        format!(
            "https://192.168.1.5:51234/f/{}",
            "0123456789abcdef0123456789abcdef"
        )
    }

    #[test]
    fn accepts_own_shape_urls() {
        assert!(validate_download_url(&good_url(), FP).is_ok());
        let loopback = format!("https://127.0.0.1:7777/f/{}", "a".repeat(32));
        assert!(validate_download_url(&loopback, FP).is_ok());
        let v6 = format!("https://[fd00::1]:7777/f/{}", "b".repeat(32));
        assert!(validate_download_url(&v6, FP).is_ok());
        let cgnat = format!("https://100.64.0.2:7777/f/{}", "c".repeat(32));
        assert!(validate_download_url(&cgnat, FP).is_ok());
    }

    #[test]
    fn rejects_public_and_hostnames() {
        let public = format!("https://8.8.8.8:7777/f/{}", "a".repeat(32));
        assert!(validate_download_url(&public, FP).is_err());
        let host = format!("https://evil.example.com:7777/f/{}", "a".repeat(32));
        assert!(validate_download_url(&host, FP).is_err());
        let documented = format!("https://192.0.2.1:7777/f/{}", "a".repeat(32));
        assert!(validate_download_url(&documented, FP).is_err());
    }

    #[test]
    fn rejects_malformed_urls() {
        // plain http
        let http = format!("http://192.168.1.5:7777/f/{}", "a".repeat(32));
        assert!(validate_download_url(&http, FP).is_err());
        // credentials in URL
        let creds = format!("https://user@192.168.1.5:7777/f/{}", "a".repeat(32));
        assert!(validate_download_url(&creds, FP).is_err());
        // query string
        let query = format!("https://192.168.1.5:7777/f/{}?x=1", "a".repeat(32));
        assert!(validate_download_url(&query, FP).is_err());
        // missing port
        let noport = format!("https://192.168.1.5/f/{}", "a".repeat(32));
        assert!(validate_download_url(&noport, FP).is_err());
        // wrong path shape
        let short = "https://192.168.1.5:7777/f/short".to_string();
        assert!(validate_download_url(&short, FP).is_err());
        let other = format!("https://192.168.1.5:7777/etc/{}", "a".repeat(32));
        assert!(validate_download_url(&other, FP).is_err());
        let extra = format!("https://192.168.1.5:7777/f/{}/extra", "a".repeat(32));
        assert!(validate_download_url(&extra, FP).is_err());
        // uppercase token is not one we issue
        let upper = format!("https://192.168.1.5:7777/f/{}", "A".repeat(32));
        assert!(validate_download_url(&upper, FP).is_err());
    }

    #[test]
    fn rejects_bad_fingerprint() {
        assert!(validate_download_url(&good_url(), "").is_err());
        assert!(validate_download_url(&good_url(), "xyz").is_err());
        assert!(validate_download_url(&good_url(), &"a".repeat(63)).is_err());
    }

    #[test]
    fn ip_ranges() {
        assert!(is_allowed_ip(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1))));
        assert!(is_allowed_ip(IpAddr::V4(Ipv4Addr::new(172, 16, 0, 1))));
        assert!(is_allowed_ip(IpAddr::V4(Ipv4Addr::new(172, 31, 255, 1))));
        assert!(!is_allowed_ip(IpAddr::V4(Ipv4Addr::new(172, 32, 0, 1))));
        assert!(is_allowed_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 0, 1))));
        assert!(!is_allowed_ip(IpAddr::V4(Ipv4Addr::new(192, 169, 0, 1))));
        assert!(is_allowed_ip(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert!(is_allowed_ip(IpAddr::V6(Ipv6Addr::LOCALHOST)));
        assert!(!is_allowed_ip(IpAddr::V6(Ipv6Addr::new(
            0x2001, 0xdb8, 0, 0, 0, 0, 0, 1
        ))));
        assert!(is_allowed_ip(IpAddr::V6(Ipv6Addr::new(
            0xfd00, 0, 0, 0, 0, 0, 0, 1
        ))));
        assert!(is_allowed_ip(IpAddr::V6(Ipv6Addr::new(
            0xfe80, 0, 0, 0, 0, 0, 0, 1
        ))));
    }

    #[tokio::test]
    async fn https_file_server_requires_pinned_cert() {
        use std::sync::Arc;
        use tokio::io::AsyncWriteExt as _;

        let dir = std::env::temp_dir().join(format!(
            "lanvoice-file-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let file_path = dir.join("payload.bin");
        let content = b"pinned-download-content";
        let mut f = tokio::fs::File::create(&file_path).await.unwrap();
        f.write_all(content).await.unwrap();
        drop(f);

        let token = "0123456789abcdef0123456789abcdef";
        let mut map = HashMap::new();
        map.insert(
            token.to_string(),
            SharedFile {
                path: file_path.clone(),
                expires_at: Instant::now() + TOKEN_TTL,
            },
        );
        let files: Files = Arc::new(std::sync::Mutex::new(map));
        let app = Router::new()
            .route("/f/:token", get(serve_file))
            .with_state(files);
        let generated = server::generate_self_signed(&["127.0.0.1".into()]).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let tls = generated.tls.clone();
        tokio::spawn(async move {
            let _ = server::serve_router_tls(listener, app, &tls).await;
        });
        let url = format!("https://127.0.0.1:{port}/f/{token}");

        // Correct fingerprint: download works over TLS.
        let client = reqwest::Client::builder()
            .no_proxy()
            .use_preconfigured_tls(
                (*crate::tls::client_config(&generated.fingerprint).unwrap()).clone(),
            )
            .build()
            .unwrap();
        let response = client.get(&url).send().await.unwrap();
        assert!(response.status().is_success());
        assert_eq!(response.bytes().await.unwrap().as_ref(), content);

        // Wrong fingerprint: handshake must fail.
        let other = server::generate_self_signed(&["127.0.0.1".into()]).unwrap();
        let impostor = reqwest::Client::builder()
            .no_proxy()
            .use_preconfigured_tls(
                (*crate::tls::client_config(&other.fingerprint).unwrap()).clone(),
            )
            .build()
            .unwrap();
        assert!(impostor.get(&url).send().await.is_err());

        let _ = tokio::fs::remove_dir_all(&dir).await;
    }

    #[test]
    fn expired_tokens_are_pruned() {
        let now = Instant::now();
        let mut files: HashMap<String, SharedFile> = HashMap::new();
        files.insert(
            "old".into(),
            SharedFile {
                path: PathBuf::from("old"),
                expires_at: now,
            },
        );
        files.insert(
            "fresh".into(),
            SharedFile {
                path: PathBuf::from("fresh"),
                expires_at: now + TOKEN_TTL,
            },
        );
        prune_expired(&mut files, now);
        assert!(!files.contains_key("old"));
        assert!(files.contains_key("fresh"));
    }

    #[test]
    fn filename_sanitization() {
        assert_eq!(clean_filename("normal.txt"), "normal.txt");
        assert_eq!(clean_filename("файл (2).pdf"), "файл (2).pdf");
        // ':' would create an NTFS alternate data stream on Windows; the
        // cleaned name must never contain one (exact form varies by OS
        // path semantics, safety does not).
        assert!(!clean_filename("a:b.txt").contains(':'));
        assert!(clean_filename("a:b.txt").ends_with("b.txt"));
        assert_eq!(clean_filename("a<b>c.txt"), "a_b_c.txt");
        assert_eq!(clean_filename("name."), "name");
        assert_eq!(clean_filename("name "), "name");
        assert_eq!(clean_filename("..."), "file");
        assert_eq!(clean_filename(""), "file");
        // Reserved device names, with and without extension.
        assert_eq!(clean_filename("CON.txt"), "_CON.txt");
        assert_eq!(clean_filename("con"), "_con");
        assert_eq!(clean_filename("COM1.log"), "_COM1.log");
        assert_eq!(clean_filename("console.txt"), "console.txt");
    }
}
