use crate::state::{AppState, DownloadCtl, FileServerInfo, Files, SharedFile};
use axum::{
    body::Body,
    extract::{Path as UrlPath, Request, State as AxState},
    http::{
        header::{ACCEPT_RANGES, CONTENT_LENGTH, CONTENT_RANGE, RANGE},
        StatusCode,
    },
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use protocol::FileOffer;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::IpAddr,
    path::{Path, PathBuf},
    sync::{
        atomic::Ordering,
        Arc,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt, SeekFrom},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use tokio_util::io::ReaderStream;
use tower::ServiceExt;
use tower_http::services::ServeFile;

/// How long a shared-file URL stays valid.
const TOKEN_TTL: Duration = Duration::from_secs(30 * 60);
/// Upper bound on simultaneously shared files; oldest are evicted beyond it.
const MAX_SHARES: usize = 256;
/// Hard cap on one download, enforced while streaming (not just from headers).
const MAX_DOWNLOAD_BYTES: u64 = 4 * 1024 * 1024 * 1024;
/// Byte cap for a downloaded file's name (peer-supplied). Always cut on a
/// char boundary — a raw byte truncate panics mid-character and strands the
/// finished download as a `.part` file.
const MAX_FILENAME_BYTES: usize = 200;
/// Longest suffix (dot included) still treated as an extension to keep
/// when truncating an over-long name.
const MAX_EXTENSION_BYTES: usize = 16;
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

/// Outcome of a `download_file` call, as opposed to an `Err(String)`
/// transport failure. `paused` keeps the `.part` file for resume;
/// `cancelled` has already discarded it.
#[derive(Serialize, Clone)]
pub struct DownloadOutcome {
    pub status: String,
    pub path: String,
}

/// Stream a file's SHA-256 (lowercase hex) without loading it into memory.
async fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = file.read(&mut buf).await.map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

/// Offer/download ids are the 32-char lowercase hex tokens we issue. The
/// id doubles as the `.part` filename, so anything else is refused before
/// it can reach a path.
fn is_token(s: &str) -> bool {
    s.len() == 32
        && s.chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

/// Normalize a peer-supplied content hash: empty stays empty (offers from
/// older builds), anything else must be 64 hex chars in a common format.
fn normalize_hash(s: &str) -> Result<String, String> {
    if s.trim().is_empty() {
        return Ok(String::new());
    }
    crate::tls::normalize_fingerprint(s)
        .ok_or_else(|| "Некорректный хэш файла".to_string())
}

/// Parse a single-range `Range` header against a file of `len` bytes.
/// Returns the inclusive `(start, end)` byte pair.
fn parse_range_header(range: &str, len: u64) -> Result<(u64, u64), ()> {
    let spec = range.trim().strip_prefix("bytes=").ok_or(())?;
    if spec.contains(',') || len == 0 {
        return Err(());
    }
    let (first, last) = spec.split_once('-').ok_or(())?;
    if first.is_empty() {
        // Suffix range: the last N bytes.
        let n: u64 = last.trim().parse().map_err(|_| ())?;
        if n == 0 {
            return Err(());
        }
        return Ok((len.saturating_sub(n), len - 1));
    }
    let start: u64 = first.trim().parse().map_err(|_| ())?;
    if start >= len {
        return Err(());
    }
    let end = if last.trim().is_empty() {
        len - 1
    } else {
        let end: u64 = last.trim().parse().map_err(|_| ())?;
        if end < start {
            return Err(());
        }
        end.min(len - 1)
    };
    Ok((start, end))
}

async fn serve_range(path: &Path, range: &str) -> Response {
    let len = match tokio::fs::metadata(path).await {
        Ok(meta) => meta.len(),
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };
    let (start, end) = match parse_range_header(range, len) {
        Ok(pair) => pair,
        Err(()) => {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(CONTENT_RANGE, format!("bytes */{len}"))
                .body(Body::empty())
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
        }
    };
    let mut file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };
    if file.seek(SeekFrom::Start(start)).await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let stream = ReaderStream::new(file.take(end - start + 1));
    Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header(CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
        .header(CONTENT_LENGTH, end - start + 1)
        .header(ACCEPT_RANGES, "bytes")
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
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
        Some(path) => {
            // Range requests (resume) are served by hand: tower's ServeFile
            // ignores the Range header and would resend the whole file.
            let range = req
                .headers()
                .get(RANGE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_owned);
            match range {
                Some(range) => serve_range(&path, &range).await,
                None => ServeFile::new(path).oneshot(req).await.into_response(),
            }
        }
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
                if let Err(e) = server::serve_router_tls(listener, app, &tls).await {
                    eprintln!("lanvoice file server stopped: {e}");
                }
            });
            // Self-check: the listener is already bound above, so the kernel
            // completes handshakes into its backlog even before the accept
            // loop runs — a failed connect here means the socket died with
            // the serve task (TLS setup error, into_std failure, ...).
            // Fail the share loudly instead of handing clients a dead URL.
            match timeout(
                Duration::from_secs(2),
                TcpStream::connect(("127.0.0.1", port)),
            )
            .await
            {
                Ok(Ok(_)) => {}
                _ => {
                    return Err(
                        "Файловый сервер недоступен (локальная проверка не прошла)"
                            .to_string(),
                    )
                }
            }
            Ok::<FileServerInfo, String>(FileServerInfo {
                port,
                fingerprint: generated.fingerprint,
            })
        })
        .await?;
    Ok((info.port, info.fingerprint.clone()))
}

/// Preference between a sharer's interface addresses in an offer:
/// private IPv4 first, then CGNAT, then link-local / IPv6 unique-local,
/// global IPv6 last (the downloader cannot even dial those today — its
/// URL validator only accepts private-range literals).
fn share_addr_score(ip: &IpAddr) -> u8 {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            if o[0] == 10
                || (o[0] == 172 && (16..=31).contains(&o[1]))
                || (o[0] == 192 && o[1] == 168)
            {
                0
            } else if o[0] == 100 && (64..=127).contains(&o[1]) {
                1
            } else if o[0] == 169 && o[1] == 254 {
                3
            } else {
                2
            }
        }
        IpAddr::V6(v6) => {
            if v6.is_unique_local() {
                1
            } else if v6.is_unicast_link_local() {
                3
            } else {
                4
            }
        }
    }
}

/// All equivalent download URLs for one offer: the primary address (the
/// one `lan_ip` resolved for this session) first, then the sharer's other
/// interface addresses, best-scored first, capped. Every URL differs only
/// in the dialed address — same port, token and pinned certificate — so
/// a downloader can simply try the next one when connecting fails.
fn build_share_urls(primary: IpAddr, others: &[IpAddr], port: u16, token: &str) -> Vec<String> {
    let mut rest: Vec<IpAddr> = others
        .iter()
        .copied()
        .filter(|ip| !ip.is_loopback() && !ip.is_unspecified() && *ip != primary)
        .collect();
    rest.sort_by_key(|ip| share_addr_score(ip));
    rest.dedup();
    let mut ips: Vec<IpAddr> = vec![primary];
    ips.extend(rest);
    ips.truncate(8);
    ips.iter()
        .map(|ip| {
            if ip.is_ipv6() {
                format!("https://[{ip}]:{port}/f/{token}")
            } else {
                format!("https://{ip}:{port}/f/{token}")
            }
        })
        .collect()
}

fn register_share(state: &AppState, token: &str, path: &str) {
    let mut files = state.files.lock().unwrap();
    let now = Instant::now();
    prune_expired(&mut files, now);
    if files.len() >= MAX_SHARES {
        if let Some(oldest) = files
            .iter()
            .min_by_key(|(_, f)| f.expires_at)
            .map(|(k, _)| k.clone())
        {
            files.remove(&oldest);
        }
    }
    files.insert(
        token.to_string(),
        SharedFile {
            path: PathBuf::from(path),
            expires_at: now + TOKEN_TTL,
        },
    );
}

struct FileDescriptor {
    name: String,
    size: u64,
    hash: String,
}

async fn describe_file(path: &str) -> Result<FileDescriptor, String> {
    let meta = tokio::fs::metadata(path).await.map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Это не файл".into());
    }
    let name = Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let hash = sha256_file(Path::new(path)).await?;
    Ok(FileDescriptor {
        name,
        size: meta.len(),
        hash,
    })
}

#[tauri::command]
pub async fn share_file(state: State<'_, AppState>, path: String) -> Result<FileOffer, String> {
    let ip = {
        let guard = state.lan_ip.lock().unwrap();
        *guard
    };
    let ip = ip.ok_or_else(|| "Нет соединения".to_string())?;
    let FileDescriptor { name, size, hash } = describe_file(&path).await?;
    let (port, fingerprint) = ensure_server(&state).await?;
    let token = uuid::Uuid::new_v4().simple().to_string();
    register_share(&state, &token, &path);
    let other_ips: Vec<IpAddr> = local_ip_address::list_afinet_netifas()
        .unwrap_or_default()
        .into_iter()
        .map(|(_, addr)| addr)
        .collect();
    let urls = build_share_urls(ip, &other_ips, port, &token);
    Ok(FileOffer {
        id: token.clone(),
        from: String::new(),
        name,
        size,
        urls,
        fingerprint,
        hash,
    })
}

fn shared_path(state: &AppState, id: &str) -> Result<PathBuf, String> {
    if !is_token(id) {
        return Err("Некорректный идентификатор файла".into());
    }
    let mut files = state.files.lock().unwrap();
    prune_expired(&mut files, Instant::now());
    let found = files.get(id).map(|f| f.path.clone());
    found.ok_or_else(|| "Файл больше недоступен: срок действия истёк или доступ закрыт".to_string())
}

#[tauri::command]
pub async fn share_file_p2p(state: State<'_, AppState>, path: String) -> Result<FileOffer, String> {
    let FileDescriptor { name, size, hash } = describe_file(&path).await?;
    let token = uuid::Uuid::new_v4().simple().to_string();
    register_share(&state, &token, &path);
    Ok(FileOffer {
        id: token.clone(),
        from: String::new(),
        name,
        size,
        urls: vec![format!("p2p:{token}")],
        fingerprint: String::new(),
        hash,
    })
}

#[tauri::command]
pub async fn p2p_share_size(state: State<'_, AppState>, id: String) -> Result<u64, String> {
    let path = shared_path(&state, &id)?;
    let meta = tokio::fs::metadata(&path)
        .await
        .map_err(|e| e.to_string())?;
    Ok(meta.len())
}

#[tauri::command]
pub async fn p2p_read_share(
    state: State<'_, AppState>,
    id: String,
    offset: u64,
    len: u32,
) -> Result<tauri::ipc::Response, String> {
    let path = shared_path(&state, &id)?;
    let len = (len as usize).min(4 * 1024 * 1024);
    let mut file = tokio::fs::File::open(&path)
        .await
        .map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(offset))
        .await
        .map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; len];
    let mut filled = 0usize;
    while filled < len {
        let n = file
            .read(&mut buf[filled..])
            .await
            .map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    buf.truncate(filled);
    Ok(tauri::ipc::Response::new(buf))
}

#[tauri::command]
pub async fn p2p_begin_part(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<u64, String> {
    if !is_token(&id) {
        return Err("Некорректный идентификатор загрузки".into());
    }
    let dir = download_dir(&app, &state)?;
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    cleanup_stale_parts(&dir).await;
    let part = part_path(&dir, &id);
    tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .open(&part)
        .await
        .map_err(|e| e.to_string())?;
    let meta = tokio::fs::metadata(&part)
        .await
        .map_err(|e| e.to_string())?;
    Ok(meta.len())
}

#[tauri::command]
pub async fn p2p_write_part(
    app: AppHandle,
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let header = |name: &str| -> Result<String, String> {
        request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(|v| v.to_string())
            .ok_or_else(|| format!("Нет заголовка {name}"))
    };
    let id = header("x-id")?;
    let offset: u64 = header("x-offset")?
        .parse()
        .map_err(|_| "Некорректное смещение".to_string())?;
    if !is_token(&id) {
        return Err("Некорректный идентификатор загрузки".into());
    }
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("Ожидались бинарные данные".into());
    };
    if offset.saturating_add(data.len() as u64) > MAX_DOWNLOAD_BYTES {
        return Err("Файл слишком большой".into());
    }
    let dir = download_dir(&app, &state)?;
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .open(part_path(&dir, &id))
        .await
        .map_err(|e| e.to_string())?;
    file.seek(SeekFrom::Start(offset))
        .await
        .map_err(|e| e.to_string())?;
    file.write_all(data).await.map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn p2p_finish_part(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    name: String,
    hash: String,
    total: u64,
) -> Result<DownloadOutcome, String> {
    if !is_token(&id) {
        return Err("Некорректный идентификатор загрузки".into());
    }
    let hash = normalize_hash(&hash)?;
    let dir = download_dir(&app, &state)?;
    let temp = part_path(&dir, &id);
    let received = tokio::fs::metadata(&temp)
        .await
        .map_err(|e| e.to_string())?
        .len();
    finish_download(&temp, &dir, &name, &hash, received, total).await
}

#[tauri::command]
pub fn revoke_file(state: State<'_, AppState>, id: String) {
    state.files.lock().unwrap().remove(&id);
}

/// Longest prefix of `s` fitting in `max_bytes` without splitting a char.
fn truncate_to_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Truncate `s` to `max_bytes`, keeping a short trailing extension (`.docx`)
/// intact and cutting the stem on a char boundary. Never panics, unlike
/// `String::truncate` with a blind byte count.
fn truncate_preserving_ext(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_owned();
    }
    let ext = match s.rfind('.') {
        Some(i) if i > 0 && s.len() - i <= MAX_EXTENSION_BYTES => &s[i..],
        _ => "",
    };
    let stem = &s[..s.len() - ext.len()];
    let stem = truncate_to_bytes(stem, max_bytes.saturating_sub(ext.len()))
        .trim_end_matches(|c| c == '.' || c == ' ');
    if stem.is_empty() {
        return truncate_to_bytes(s, max_bytes).to_owned();
    }
    let mut out = String::with_capacity(stem.len() + ext.len());
    out.push_str(stem);
    out.push_str(ext);
    out
}

fn is_bidi_control(c: char) -> bool {
    matches!(c, '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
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
                || is_bidi_control(c)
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
    if cleaned.len() > MAX_FILENAME_BYTES {
        cleaned = truncate_preserving_ext(&cleaned, MAX_FILENAME_BYTES);
    }
    let stem = cleaned.split('.').next().unwrap_or("");
    let upper = stem.to_ascii_uppercase();
    let reserved = matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper[3..].chars().all(|c| ('1'..='9').contains(&c)));
    if reserved {
        cleaned = format!("_{cleaned}");
        // The "_" prefix must not push the name back over the cap.
        cleaned = truncate_preserving_ext(&cleaned, MAX_FILENAME_BYTES);
    }
    cleaned
}

/// Atomically reserve a free destination path by creating it empty
/// (`create_new`), so two concurrent finishes can never pick the same
/// target and overwrite each other. The caller renames the finished
/// `.part` over the placeholder (an existing-file rename replaces it).
fn reserve_unique_path(dir: &Path, name: &str) -> std::io::Result<PathBuf> {
    let clean = clean_filename(name);
    let stem = Path::new(&clean)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    let ext = Path::new(&clean)
        .extension()
        .map(|e| e.to_string_lossy().into_owned());
    for n in 0..10_000u32 {
        let candidate = if n == 0 {
            clean.clone()
        } else {
            let suffix = match &ext {
                Some(e) => format!(" ({n}).{e}"),
                None => format!(" ({n})"),
            };
            // Reserve room for the suffix before cutting the stem:
            // truncating the finished candidate could drop the suffix
            // itself and loop forever regenerating the same taken name.
            let budget = MAX_FILENAME_BYTES.saturating_sub(suffix.len());
            let stem_cut = truncate_to_bytes(&stem, budget);
            let stem_cut = match stem_cut.trim_end_matches(|c| c == '.' || c == ' ') {
                "" => stem_cut,
                t => t,
            };
            format!("{stem_cut}{suffix}")
        };
        let path = dir.join(candidate);
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(_) => return Ok(path),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::AlreadyExists,
        "Не удалось подобрать свободное имя файла",
    ))
}

fn has_image_extension(name: &str) -> bool {
    matches!(
        Path::new(name)
            .extension()
            .map(|e| e.to_string_lossy().to_ascii_lowercase())
            .as_deref(),
        Some("png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "avif")
    )
}

fn looks_like_image(head: &[u8], name: &str) -> bool {
    let ext = Path::new(name)
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => head.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]),
        "jpg" | "jpeg" => head.starts_with(&[0xFF, 0xD8, 0xFF]),
        "gif" => head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a"),
        "webp" => head.len() >= 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"WEBP",
        "bmp" => head.starts_with(b"BM"),
        "avif" => head.len() >= 12 && &head[4..8] == b"ftyp" && (&head[8..12] == b"avif" || &head[8..12] == b"avis"),
        _ => true,
    }
}

async fn read_head(path: &Path) -> Result<Vec<u8>, String> {
    let mut file = tokio::fs::File::open(path).await.map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; 16];
    let mut filled = 0;
    while filled < buf.len() {
        let n = file.read(&mut buf[filled..]).await.map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        filled += n;
    }
    buf.truncate(filled);
    Ok(buf)
}

/// Only private/link-local destinations are legitimate file-share
/// endpoints (peers are on the same LAN; loopback is never a remote
/// peer, and accepting it would let a peer bounce downloads off the
/// local user's own ports). Hostnames are rejected outright:
/// the app only ever generates IP-literal URLs, and a hostname could resolve
/// (or be rebound) to somewhere unexpected.
fn is_allowed_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_private()
                || (o[0] == 169 && o[1] == 254) // link-local
                || (o[0] == 100 && (64..=127).contains(&o[1])) // CGNAT (e.g. Tailscale)
        }
        IpAddr::V6(v6) => {
            v6.is_unique_local() || (v6.segments()[0] & 0xffc0) == 0xfe80
            // link-local fe80::/10
        }
    }
}

struct ParsedDownload {
    url: reqwest::Url,
    fingerprint: String,
}

/// A peer-supplied offer URL must look exactly like one our own file server
/// produces: `https://<literal private IP>:<unprivileged port>/f/<32 hex token>`,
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
    match parsed.port() {
        None => return Err("В адресе файла не указан порт".into()),
        Some(port) if port < 1024 => return Err("Недопустимый порт в адресе файла".into()),
        Some(_) => {}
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

/// The built-in download folder: system Downloads/LanVoice. Used whenever
/// the user has not picked a custom folder in Settings -> Профиль.
fn builtin_download_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .download_dir()
        .map_err(|e| e.to_string())?
        .join("LanVoice"))
}

/// The effective download folder: the user-chosen one when set (synced from
/// the frontend setting), otherwise the default. Every download path
/// resolves through here at the moment it starts, so a folder change
/// applies to new downloads (an already-running HTTPS download keeps the
/// folder it captured at its start).
fn download_dir(app: &AppHandle, state: &AppState) -> Result<PathBuf, String> {
    if let Some(dir) = state.download_dir.lock().unwrap().clone() {
        return Ok(dir);
    }
    builtin_download_dir(app)
}

/// Frontend: show the built-in folder in Settings while no custom one is set.
#[tauri::command]
pub fn default_download_dir(app: AppHandle) -> Result<String, String> {
    Ok(builtin_download_dir(&app)?
        .to_string_lossy()
        .into_owned())
}

/// Frontend: sync the persisted `downloadDir` setting (''/None = default).
/// Only absolute paths are accepted — the picker always produces one, and a
/// relative path would silently depend on the process working directory.
#[tauri::command]
pub fn set_download_dir(state: State<'_, AppState>, dir: Option<String>) -> Result<(), String> {
    let dir = dir.map(|d| d.trim().to_owned()).filter(|d| !d.is_empty());
    let mut slot = state.download_dir.lock().unwrap();
    match dir {
        None => {
            *slot = None;
            Ok(())
        }
        Some(d) => {
            let path = PathBuf::from(d);
            if !path.is_absolute() {
                return Err("Папка загрузок должна быть абсолютным путём".into());
            }
            *slot = Some(path);
            Ok(())
        }
    }
}

/// Deterministic `.part` path per download id, so a later attempt can
/// resume where an interrupted one stopped. `id` must pass `is_token`.
fn part_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!(".lanvoice-{id}.part"))
}

/// Verify a completed `.part` (size + content hash when the offer carried
/// one) and rename it into place. A size mismatch keeps the part for
/// resume; a hash mismatch deletes it — the bytes are not what was offered.
async fn finish_download(
    temp: &Path,
    dir: &Path,
    name: &str,
    hash: &str,
    received: u64,
    total: u64,
) -> Result<DownloadOutcome, String> {
    if total > 0 && received != total {
        return Err("Неполная загрузка: размер не совпал с объявленным".into());
    }
    if !hash.is_empty() {
        let actual = sha256_file(temp).await?;
        if actual != hash {
            let _ = tokio::fs::remove_file(temp).await;
            return Err("Хэш файла не совпал с указанным в предложении".into());
        }
    }
    if has_image_extension(name) {
        let head = read_head(temp).await?;
        if !looks_like_image(&head, name) {
            let _ = tokio::fs::remove_file(temp).await;
            return Err("Файл не является изображением, хотя назван как изображение".into());
        }
    }
    let target = reserve_unique_path(dir, name).map_err(|e| e.to_string())?;
    match tokio::fs::rename(temp, &target).await {
        Ok(()) => Ok(DownloadOutcome {
            status: "done".into(),
            path: target.to_string_lossy().into_owned(),
        }),
        Err(e) => {
            let _ = tokio::fs::remove_file(&target).await;
            Err(e.to_string())
        }
    }
}

/// Flatten an error with its source chain ("error sending request for
/// url (...): client error (Connect): tcp connect error: Connection
/// refused (os error 10061)") — reqwest's Display alone hides whether the
/// peer refused, timed out, or failed the TLS handshake.
fn error_chain(err: &(dyn std::error::Error + 'static)) -> String {
    let mut out = err.to_string();
    let mut source = err.source();
    while let Some(s) = source {
        out.push_str(": ");
        out.push_str(&s.to_string());
        source = s.source();
    }
    out
}

/// Why one candidate address failed: `Transport` errors happen before any
/// response headers (connect refused/timeout, TLS handshake) and are
/// worth retrying on the sharer's next address; `Fatal` errors mean that
/// address answered and spoke to us — retrying elsewhere cannot help.
enum AttemptError {
    Transport(String),
    Fatal(String),
}

impl From<String> for AttemptError {
    fn from(message: String) -> Self {
        AttemptError::Fatal(message)
    }
}

async fn stream_to_candidate(
    app: &AppHandle,
    id: &str,
    client: &reqwest::Client,
    parsed: &ParsedDownload,
    dir: &Path,
    name: &str,
    hash: &str,
    ctl: &Arc<DownloadCtl>,
) -> Result<DownloadOutcome, AttemptError> {
    // Download into a deterministic `.part` first; the destination is only
    // replaced after the body is complete and verified. An existing part
    // (paused / interrupted earlier) resumes via a Range request.
    let temp = part_path(dir, id);
    let mut offset = tokio::fs::metadata(&temp)
        .await
        .map(|m| m.len())
        .unwrap_or(0);
    if offset > MAX_DOWNLOAD_BYTES {
        let _ = tokio::fs::remove_file(&temp).await;
        offset = 0;
    }
    let mut use_range = offset > 0;
    loop {
        let mut request = client.get(parsed.url.clone());
        if use_range {
            request = request.header("range", format!("bytes={offset}-"));
        }
        let response = timeout(HEADER_TIMEOUT, request.send())
            .await
            .map_err(|_| {
                AttemptError::Transport("Таймаут подключения к пиру".to_string())
            })?
            .map_err(|e| AttemptError::Transport(error_chain(&e)))?;

        if response.status() == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && use_range {
            // The part already covers the whole file, or it is garbage.
            // Only the content hash can tell the two apart.
            if !hash.is_empty()
                && sha256_file(&temp).await.ok().as_deref() == Some(hash)
            {
                return finish_download(&temp, dir, name, hash, offset, offset)
                    .await
                    .map_err(AttemptError::Fatal);
            }
            let _ = tokio::fs::remove_file(&temp).await;
            offset = 0;
            use_range = false;
            continue;
        }
        if !response.status().is_success() {
            return Err(AttemptError::Fatal(format!(
                "Сервер ответил {}",
                response.status()
            )));
        }
        let partial = response.status() == reqwest::StatusCode::PARTIAL_CONTENT;
        let base = if partial { offset } else { 0 };
        let total = base + response.content_length().unwrap_or(0);
        if total > MAX_DOWNLOAD_BYTES {
            let _ = tokio::fs::remove_file(&temp).await;
            return Err(AttemptError::Fatal(
                "Файл превышает допустимый размер".into(),
            ));
        }

        match download_body(app, id, response, &temp, base, total, partial, ctl).await {
            Ok(BodyOutcome::Complete(received)) => {
                return finish_download(&temp, dir, name, hash, received, total)
                    .await
                    .map_err(AttemptError::Fatal)
            }
            Ok(BodyOutcome::Paused) => {
                return Ok(DownloadOutcome {
                    status: "paused".into(),
                    path: String::new(),
                })
            }
            Ok(BodyOutcome::Cancelled) => {
                let _ = tokio::fs::remove_file(&temp).await;
                return Ok(DownloadOutcome {
                    status: "cancelled".into(),
                    path: String::new(),
                })
            }
            // Transport errors keep the `.part` so a retry resumes.
            Err(message) => return Err(AttemptError::Fatal(message)),
        }
    }
}

async fn stream_to(
    app: &AppHandle,
    id: &str,
    candidates: &[ParsedDownload],
    dir: &Path,
    name: &str,
    hash: &str,
    ctl: &Arc<DownloadCtl>,
) -> Result<DownloadOutcome, String> {
    let first = candidates
        .first()
        .ok_or_else(|| "Нет адресов для загрузки".to_string())?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .use_preconfigured_tls((*crate::tls::client_config(&first.fingerprint)?).clone())
        .build()
        .map_err(|e| error_chain(&e))?;

    // Candidates are the same server on different interface addresses:
    // connection-level failures fall through to the next address, anything
    // past response headers is final for this attempt.
    let mut last_transport = String::new();
    for parsed in candidates {
        match stream_to_candidate(app, id, &client, parsed, dir, name, hash, ctl).await {
            Ok(outcome) => return Ok(outcome),
            Err(AttemptError::Transport(message)) => last_transport = message,
            Err(AttemptError::Fatal(message)) => return Err(message),
        }
    }
    Err(last_transport)
}

enum BodyOutcome {
    Complete(u64),
    Paused,
    Cancelled,
}

async fn download_body(
    app: &AppHandle,
    id: &str,
    mut response: reqwest::Response,
    temp: &Path,
    base: u64,
    total: u64,
    append: bool,
    ctl: &Arc<DownloadCtl>,
) -> Result<BodyOutcome, String> {
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .append(append)
        .truncate(!append)
        .open(temp)
        .await
        .map_err(|e| e.to_string())?;
    let mut received = base;
    let mut last = Instant::now();
    loop {
        // Pause/cancel are honored between chunks; the partial file makes
        // both safe (resume continues from `received`).
        if ctl.cancel_requested() {
            let _ = file.flush().await;
            return Ok(BodyOutcome::Cancelled);
        }
        if ctl.pause_requested() {
            let _ = file.flush().await;
            return Ok(BodyOutcome::Paused);
        }
        let chunk = match timeout(CHUNK_IDLE_TIMEOUT, response.chunk()).await {
            Err(_) => return Err("Таймаут: пир перестал отвечать".into()),
            Ok(Ok(Some(chunk))) => chunk,
            Ok(Ok(None)) => break,
            Ok(Err(e)) => return Err(error_chain(&e)),
        };
        received += chunk.len() as u64;
        if received > MAX_DOWNLOAD_BYTES {
            return Err("Файл превышает допустимый размер".into());
        }
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        if last.elapsed() >= Duration::from_millis(100) {
            last = Instant::now();
            let _ = app.emit_to(
                "main",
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
    let _ = app.emit_to(
        "main",
        "file-progress",
        Progress {
            id: id.to_string(),
            received,
            total: received,
        },
    );
    Ok(BodyOutcome::Complete(received))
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
    state: &AppState,
    id: &str,
    urls: &[String],
    name: &str,
    fingerprint: &str,
    hash: &str,
) -> Result<DownloadOutcome, String> {
    if !is_token(id) {
        return Err("Некорректный идентификатор загрузки".into());
    }
    let hash = normalize_hash(hash)?;
    // Every offer URL is validated strictly; malformed alternates are
    // dropped, but if none survive the first validation error is reported.
    let mut candidates: Vec<ParsedDownload> = Vec::new();
    let mut first_error: Option<String> = None;
    for candidate in urls {
        match validate_download_url(candidate, fingerprint) {
            Ok(parsed) => {
                if !candidates.iter().any(|c| c.url == parsed.url) {
                    candidates.push(parsed);
                }
            }
            Err(e) => {
                first_error.get_or_insert(e);
            }
        }
    }
    if candidates.is_empty() {
        return Err(first_error.unwrap_or_else(|| "В предложении нет адреса файла".into()));
    }
    let dir = download_dir(app, state)?;
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    cleanup_stale_parts(&dir).await;
    let ctl = Arc::new(DownloadCtl::default());
    state
        .downloads
        .lock()
        .unwrap()
        .insert(id.to_string(), ctl.clone());
    let result = stream_to(app, id, &candidates, &dir, name, &hash, &ctl).await;
    state.downloads.lock().unwrap().remove(id);
    result
}

#[tauri::command]
pub async fn download_file(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    urls: Vec<String>,
    name: String,
    fingerprint: String,
    hash: String,
) -> Result<DownloadOutcome, String> {
    // Every failure path emits file-error so the UI transfer never sticks in
    // the "downloading" state (validation and setup errors included).
    // Paused/cancelled outcomes resolve normally — the return value tells
    // the UI which one happened, no error event is emitted for them.
    match download_inner(&app, &state, &id, &urls, &name, &fingerprint, &hash).await {
        Ok(outcome) => {
            if outcome.status == "done" {
                let _ = app.emit_to(
                    "main",
                    "file-done",
                    Done {
                        id,
                        path: outcome.path.clone(),
                    },
                );
            }
            Ok(outcome)
        }
        Err(message) => {
            let _ = app.emit_to(
                "main",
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

/// Ask the download loop for `id` to stop between chunks and keep its
/// `.part` file. No-op when no such download is running (e.g. pausing a
/// queued transfer is handled entirely on the frontend).
#[tauri::command]
pub fn pause_download(state: State<'_, AppState>, id: String) {
    if let Some(ctl) = state.downloads.lock().unwrap().get(&id).cloned() {
        ctl.pause.store(true, Ordering::Relaxed);
    }
}

/// Cancel a download: signal the running loop (it exits as `cancelled`
/// and discards its `.part`), or — when nothing is running, e.g. a paused
/// transfer from an earlier session — delete the leftover `.part` now.
#[tauri::command]
pub async fn cancel_download(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    if !is_token(&id) {
        return Err("Некорректный идентификатор загрузки".into());
    }
    if let Some(ctl) = state.downloads.lock().unwrap().get(&id).cloned() {
        ctl.cancel.store(true, Ordering::Relaxed);
        return Ok(());
    }
    let dir = download_dir(&app, &state)?;
    let _ = tokio::fs::remove_file(part_path(&dir, &id)).await;
    Ok(())
}

/// Persist a pasted screenshot (image bytes from the webview clipboard)
/// under the temp dir so it can go through the normal file-offer path.
#[tauri::command]
pub async fn save_pasted_image(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    const MAX_PASTED_BYTES: usize = 25 * 1024 * 1024;
    let ext = request
        .headers()
        .get("x-ext")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("png")
        .to_string();
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err("Ожидались бинарные данные".into());
    };
    if data.is_empty() {
        return Err("Пустой снимок".into());
    }
    if data.len() > MAX_PASTED_BYTES {
        return Err("Снимок слишком большой".into());
    }
    let ext = ext.to_ascii_lowercase();
    let ext = match ext.as_str() {
        "jpg" | "jpeg" => "jpg",
        "webp" => "webp",
        "gif" => "gif",
        "bmp" => "bmp",
        "avif" => "avif",
        _ => "png",
    };
    let dir = std::env::temp_dir().join("lanvoice-pastes");
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    sweep_old_files(&dir, Duration::from_secs(24 * 60 * 60)).await;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!(
        "screenshot-{stamp}-{}.{ext}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    ));
    tokio::fs::write(&path, data)
        .await
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// Copy a locally picked/shared image into the app cache so chat history
/// can keep rendering it after restarts (picked files may live in scoped
/// folders that the asset protocol cannot later serve or that move).
#[tauri::command]
pub async fn cache_chat_image(app: AppHandle, path: String) -> Result<String, String> {
    const MAX_CACHED_BYTES: u64 = 25 * 1024 * 1024;
    let src = PathBuf::from(&path);
    let meta = tokio::fs::metadata(&src).await.map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("Это не файл".into());
    }
    if meta.len() > MAX_CACHED_BYTES {
        return Err("Файл слишком большой для кэша чата".into());
    }
    let ext = src
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let ext = match ext.as_str() {
        "jpg" | "jpeg" => "jpg",
        "webp" => "webp",
        "gif" => "gif",
        "bmp" => "bmp",
        "avif" => "avif",
        "png" => "png",
        _ => return Err("Поддерживаются только изображения".into()),
    };
    let dir = chat_image_dir(&app)?;
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    let data = tokio::fs::read(&src).await.map_err(|e| e.to_string())?;
    let name: String = Sha256::digest(&data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let dest = dir.join(format!("{name}.{ext}"));
    tokio::fs::write(&dest, data)
        .await
        .map_err(|e| e.to_string())?;
    Ok(dest.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn clear_chat_image_cache(app: AppHandle) -> Result<(), String> {
    match tokio::fs::remove_dir_all(chat_image_dir(&app)?).await {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

#[tauri::command]
pub async fn prune_chat_image_cache(app: AppHandle, paths: Vec<PathBuf>) -> Result<(), String> {
    let dir = chat_image_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let pinned = paths.into_iter().collect();
        prune_image_cache(&dir, &pinned, CHAT_IMAGE_MAX_FILES, CHAT_IMAGE_MAX_TOTAL);
    })
    .await
    .map_err(|e| e.to_string())
}

fn chat_image_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("chat-images"))
}

const CHAT_IMAGE_MAX_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const CHAT_IMAGE_MAX_FILES: usize = 500;
const CHAT_IMAGE_MAX_TOTAL: u64 = 512 * 1024 * 1024;

fn prune_image_cache(
    dir: &Path,
    keep: &std::collections::HashSet<PathBuf>,
    max_files: usize,
    max_total: u64,
) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(bool, std::time::SystemTime, u64, PathBuf)> = rd
        .flatten()
        .filter_map(|entry| {
            let meta = entry.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            let path = entry.path();
            let kept = keep.contains(&path);
            Some((kept, meta.modified().ok()?, meta.len(), path))
        })
        .collect();
    files.sort_by(|a, b| (b.0, b.1).cmp(&(a.0, a.1)));
    let cutoff = std::time::SystemTime::now() - CHAT_IMAGE_MAX_AGE;
    let mut count = 0usize;
    let mut total = 0u64;
    for (kept, modified, len, path) in files {
        let fits = modified >= cutoff && count < max_files && total + len <= max_total;
        if kept || fits {
            count += 1;
            total += len;
        } else {
            let _ = std::fs::remove_file(path);
        }
    }
}

async fn sweep_old_files(dir: &Path, max_age: Duration) {
    let Ok(mut rd) = tokio::fs::read_dir(dir).await else {
        return;
    };
    let cutoff = std::time::SystemTime::now() - max_age;
    while let Ok(Some(entry)) = rd.next_entry().await {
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

    #[test]
    fn image_cache_is_capped_and_keeps_newest_copy() {
        let dir = std::env::temp_dir().join(format!("lv-cache-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..5 {
            std::fs::write(dir.join(format!("{i}.png")), [0u8; 100]).unwrap();
        }
        let keep = dir.join("0.png");
        let pinned = [keep.clone()].into_iter().collect();
        prune_image_cache(&dir, &pinned, 10, 250);
        assert!(keep.exists());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);
        prune_image_cache(&dir, &pinned, 1, 10_000);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        prune_image_cache(&dir, &pinned, 0, 0);
        assert!(keep.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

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
    fn rejects_loopback_and_privileged_ports() {
        let loopback = format!("https://127.0.0.1:7777/f/{}", "a".repeat(32));
        assert!(validate_download_url(&loopback, FP).is_err());
        let low_port = format!("https://192.168.1.5:443/f/{}", "a".repeat(32));
        assert!(validate_download_url(&low_port, FP).is_err());
        let ssh = format!("https://192.168.1.5:22/f/{}", "a".repeat(32));
        assert!(validate_download_url(&ssh, FP).is_err());
    }

    #[test]
    fn long_multibyte_names_do_not_panic_and_keep_extension() {
        let mixed = format!("Отчёт 2024 {}.pdf", "финал ".repeat(60));
        for len in 100..140 {
            let name: String = mixed.chars().take(len).collect::<String>() + ".pdf";
            let cleaned = clean_filename(&name);
            assert!(cleaned.len() <= MAX_FILENAME_BYTES, "{} bytes", cleaned.len());
            assert!(cleaned.ends_with(".pdf"), "{cleaned}");
        }
        let odd = format!("a{}.txt", "я".repeat(150));
        let cleaned = clean_filename(&odd);
        assert!(cleaned.len() <= MAX_FILENAME_BYTES);
        assert!(cleaned.ends_with(".txt"));
    }

    #[test]
    fn bidi_overrides_are_neutralised() {
        let cleaned = clean_filename("invoice\u{202E}txt.exe");
        assert!(!cleaned.contains('\u{202E}'));
    }

    #[test]
    fn image_signatures_are_checked() {
        assert!(looks_like_image(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0], "a.png"));
        assert!(!looks_like_image(b"MZ\x90\x00", "a.png"));
        assert!(looks_like_image(&[0xFF, 0xD8, 0xFF, 0xE0], "a.JPG"));
        assert!(looks_like_image(b"GIF89a....", "a.gif"));
        assert!(looks_like_image(b"RIFF\x00\x00\x00\x00WEBP", "a.webp"));
        assert!(!looks_like_image(b"RIFF\x00\x00\x00\x00WAVE", "a.webp"));
        assert!(looks_like_image(b"anything", "notes.txt"));
        assert!(has_image_extension("x.PNG"));
        assert!(!has_image_extension("x.svg"));
    }

    #[test]
    fn reserved_names_are_unique_and_never_overwrite() {
        let dir = std::env::temp_dir().join(format!("lanvoice-test-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = reserve_unique_path(&dir, "photo.png").unwrap();
        let b = reserve_unique_path(&dir, "photo.png").unwrap();
        assert_ne!(a, b);
        assert!(b.file_name().unwrap().to_string_lossy().contains("(1)"));
        let _ = std::fs::remove_dir_all(&dir);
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
        assert!(!is_allowed_ip(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert!(!is_allowed_ip(IpAddr::V6(Ipv6Addr::LOCALHOST)));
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

        // Range request (resume): 206 + Content-Range + just the tail.
        let ranged = client
            .get(&url)
            .header("range", "bytes=6-15")
            .send()
            .await
            .unwrap();
        assert_eq!(ranged.status(), reqwest::StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            ranged.headers()["content-range"],
            format!("bytes 6-15/{}", content.len())
        );
        assert_eq!(ranged.bytes().await.unwrap().as_ref(), &content[6..16]);

        // Unsatisfiable range: 416 with `bytes */len`.
        let unsatisfiable = client
            .get(&url)
            .header("range", "bytes=9999-")
            .send()
            .await
            .unwrap();
        assert_eq!(
            unsatisfiable.status(),
            reqwest::StatusCode::RANGE_NOT_SATISFIABLE
        );
        assert_eq!(
            unsatisfiable.headers()["content-range"],
            format!("bytes */{}", content.len())
        );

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
    fn parses_range_headers() {
        assert_eq!(parse_range_header("bytes=0-", 100), Ok((0, 99)));
        assert_eq!(parse_range_header("bytes=10-", 100), Ok((10, 99)));
        assert_eq!(parse_range_header("bytes=10-19", 100), Ok((10, 19)));
        assert_eq!(parse_range_header("bytes=90-9999", 100), Ok((90, 99)));
        assert_eq!(parse_range_header("bytes=-10", 100), Ok((90, 99)));
        assert_eq!(parse_range_header("bytes=-9999", 100), Ok((0, 99)));
        assert_eq!(parse_range_header("bytes=99-", 100), Ok((99, 99)));
        // Unsatisfiable / malformed.
        assert!(parse_range_header("bytes=100-", 100).is_err());
        assert!(parse_range_header("bytes=50-40", 100).is_err());
        assert!(parse_range_header("bytes=-0", 100).is_err());
        assert!(parse_range_header("bytes=0-1,5-9", 100).is_err());
        assert!(parse_range_header("items=0-9", 100).is_err());
        assert!(parse_range_header("bytes=abc-", 100).is_err());
        assert!(parse_range_header("bytes=0-", 0).is_err());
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
    fn share_urls_put_primary_first_and_dedupe() {
        let primary: IpAddr = "192.168.10.8".parse().unwrap();
        let others: Vec<IpAddr> = vec![
            "192.168.10.8".parse().unwrap(), // duplicate of primary
            "169.254.83.107".parse().unwrap(), // link-local: scored last
            "100.64.0.5".parse().unwrap(),     // CGNAT range
            "192.168.56.1".parse().unwrap(),   // private
            "127.0.0.1".parse().unwrap(),      // loopback: dropped
        ];
        let urls = build_share_urls(primary, &others, 58550, "abc123");
        assert_eq!(
            urls,
            vec![
                "https://192.168.10.8:58550/f/abc123",
                "https://192.168.56.1:58550/f/abc123",
                "https://100.64.0.5:58550/f/abc123",
                "https://169.254.83.107:58550/f/abc123",
            ]
        );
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

    #[test]
    fn filename_truncation_never_splits_a_char_and_keeps_extension() {
        // Regression: a blind byte-count truncate panicked when byte 200
        // fell inside a multi-byte character ("a" + 100x Cyrillic = 201
        // bytes; the 100th char spans bytes 199..201) — after the whole
        // download had landed, leaving the file stuck as `.part`.
        let cleaned = clean_filename(&format!("a{}.docx", "ф".repeat(120)));
        assert!(cleaned.len() <= 200, "too long: {} bytes", cleaned.len());
        assert!(cleaned.ends_with(".docx"), "extension lost: {cleaned}");
        assert!(cleaned.starts_with('a'));

        // No extension to preserve.
        let cleaned = clean_filename(&format!("a{}", "ф".repeat(120)));
        assert!(cleaned.len() <= 200);
        assert!(cleaned.starts_with('a'));

        // 4-byte (emoji) and 3-byte (CJK) characters at the cut point.
        for ch in ['\u{1f600}', '\u{6f22}'] {
            let cleaned = clean_filename(&format!("a{}.txt", ch.to_string().repeat(80)));
            assert!(cleaned.len() <= 200);
            assert!(cleaned.ends_with(".txt"), "extension lost: {cleaned}");
        }

        // Exactly 200 bytes stays untouched; 201 ASCII bytes truncate.
        let exact = "a".repeat(196) + ".txt";
        assert_eq!(clean_filename(&exact), exact);
        let over = clean_filename(&("a".repeat(197) + ".txt"));
        assert_eq!(over.len(), 200);
        assert!(over.ends_with(".txt"));

        // A very long suffix after the last dot is not an extension worth
        // preserving; the result must still fit the cap.
        let cleaned = clean_filename(&format!("{}.{}", "a".repeat(50), "b".repeat(300)));
        assert!(cleaned.len() <= 200);
    }

    #[test]
    fn unique_path_keeps_long_candidates_within_limit() {
        let dir = std::env::temp_dir().join(format!(
            "lanvoice-unique-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let long = format!("a{}.docx", "ф".repeat(120));

        // reserve_unique_path creates the placeholder itself.
        let first = reserve_unique_path(&dir, &long).unwrap();

        // The " (1)" suffix must survive truncation (not be cut off,
        // which would regenerate the taken name forever).
        let second = reserve_unique_path(&dir, &long).unwrap();
        let second_name = second.file_name().unwrap().to_string_lossy();
        assert!(
            second_name.len() <= 200,
            "candidate too long: {} bytes",
            second_name.len()
        );
        assert!(
            second_name.ends_with(".docx"),
            "extension lost: {second_name}"
        );
        assert!(second_name.contains(" (1)"), "suffix lost: {second_name}");
        assert_ne!(first, second);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
