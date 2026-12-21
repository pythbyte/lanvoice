//! YouTube search/resolve for the shared music queue.
//!
//! The room server deliberately stays offline: only the searching client
//! talks to YouTube, from its own machine/IP, and hands the chosen item
//! (`video_id` + title + duration) to the queue. Two shapes are needed:
//! search results (for the music panel's search box) and a single video
//! resolved from a pasted link. Both are read out of the `ytInitialData`
//! JSON blob the watch/results pages embed — no API key, at the price of
//! depending on that page structure (a failed parse surfaces as an error,
//! and pasting a link keeps working through the same path).

use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Manager};

const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
    (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/// One video as shown in search results / resolved from a link. Field
/// names cross to TS verbatim (snake_case), matching the protocol types.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct YtVideo {
    pub video_id: String,
    pub title: String,
    pub channel: String,
    pub duration_sec: u64,
    pub thumbnail: String,
}

fn thumbnail(video_id: &str) -> String {
    format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg")
}

fn is_video_id_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

/// Pull the 11-char video id out of a pasted link (watch/shorts/embed/
/// live/youtu.be) or accept a bare id as-is.
pub fn extract_video_id(input: &str) -> Option<String> {
    let s = input.trim();
    let take = |rest: &str| -> Option<String> {
        let id: String = rest.bytes().take_while(|&b| is_video_id_char(b)).take(11).map(|b| b as char).collect();
        if id.len() == 11 && id.bytes().all(is_video_id_char) {
            Some(id)
        } else {
            None
        }
    };
    if s.len() == 11 && s.bytes().all(is_video_id_char) {
        return Some(s.to_string());
    }
    for marker in ["watch?v=", "youtu.be/", "/shorts/", "/embed/", "/live/", "/v/"] {
        if let Some(pos) = s.find(marker) {
            if let Some(id) = take(&s[pos + marker.len()..]) {
                return Some(id);
            }
        }
    }
    // `v=` inside a longer query (watch?t=1&v=…).
    if let Some(pos) = s.find("&v=") {
        return take(&s[pos + 3..]);
    }
    None
}

/// "3:45" / "1:02:03" / "45" -> seconds. `None` for anything else
/// (live badges, missing lengths) — the queue needs a finite duration.
pub fn parse_duration_text(text: &str) -> Option<u64> {
    let mut total: u64 = 0;
    for part in text.split(':') {
        let n: u64 = part.trim().parse().ok()?;
        total = total.checked_mul(60)?.checked_add(n)?;
    }
    Some(total)
}

fn percent_encode_query(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for &b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

async fn fetch_page(url: &str) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent(USER_AGENT)
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .map_err(|e| format!("Не удалось создать HTTP-клиент: {e}"))?;
    let resp = client
        .get(url)
        .header("Accept-Language", "ru-RU,ru;q=0.9,en;q=0.5")
        .send()
        .await
        .map_err(|e| format!("YouTube недоступен: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("YouTube ответил {}", resp.status()));
    }
    resp.text()
        .await
        .map_err(|e| format!("Не удалось прочитать страницу YouTube: {e}"))
}

/// Extract and parse the `ytInitialData` JSON object embedded in a page:
/// find the first `{` after the marker and brace-match to its close
/// (string-aware, since titles contain braces and quotes).
fn extract_initial_data(html: &str) -> Option<Value> {
    let marker = html.find("ytInitialData")?;
    let start = html[marker..].find('{')? + marker;
    let bytes = html.as_bytes();
    let mut depth = 0i32;
    let mut in_str = false;
    let mut escaped = false;
    for (i, &b) in bytes.iter().enumerate().skip(start) {
        if in_str {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_str = false;
            }
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return serde_json::from_str(&html[start..=i]).ok();
                }
            }
            _ => {}
        }
    }
    None
}

fn runs_text(value: &Value) -> Option<String> {
    // {"runs":[{"text":"…"}]} or {"simpleText":"…"}
    if let Some(t) = value["simpleText"].as_str() {
        return Some(t.to_string());
    }
    value["runs"][0]["text"].as_str().map(|s| s.to_string())
}

fn parse_video_renderer(o: &Value) -> Option<YtVideo> {
    let video_id = o["videoId"].as_str()?.to_string();
    if video_id.len() != 11 || !video_id.bytes().all(is_video_id_char) {
        return None;
    }
    let title = runs_text(&o["title"])?;
    let channel = runs_text(&o["ownerText"])
        .or_else(|| runs_text(&o["longBylineText"]))
        .unwrap_or_default();
    let duration_sec = parse_duration_text(o["lengthText"]["simpleText"].as_str()?)?;
    if duration_sec == 0 {
        return None;
    }
    Some(YtVideo {
        thumbnail: thumbnail(&video_id),
        video_id,
        title,
        channel,
        duration_sec,
    })
}

/// Walk the JSON tree collecting every `videoRenderer` (search results),
/// de-duplicated by id in first-seen order.
fn collect_videos(root: &Value, out: &mut Vec<YtVideo>, seen: &mut HashSet<String>) {
    match root {
        Value::Object(map) => {
            if let Some(renderer) = map.get("videoRenderer") {
                if let Some(video) = parse_video_renderer(renderer) {
                    if seen.insert(video.video_id.clone()) {
                        out.push(video);
                    }
                }
                return;
            }
            for value in map.values() {
                collect_videos(value, out, seen);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_videos(item, out, seen);
            }
        }
        _ => {}
    }
}

/// Find `videoDetails` (watch-page metadata) anywhere in the tree.
fn find_video_details(root: &Value) -> Option<YtVideo> {
    match root {
        Value::Object(map) => {
            if let Some(details) = map.get("videoDetails") {
                if let (Some(id), Some(title), Some(len)) = (
                    details["videoId"].as_str(),
                    details["title"].as_str(),
                    details["lengthSeconds"].as_str(),
                ) {
                    if let Ok(duration_sec) = len.parse::<u64>() {
                        if duration_sec > 0 {
                            return Some(YtVideo {
                                thumbnail: thumbnail(id),
                                video_id: id.to_string(),
                                title: title.to_string(),
                                channel: details["author"].as_str().unwrap_or_default().to_string(),
                                duration_sec,
                            });
                        }
                    }
                }
            }
            for value in map.values() {
                if let Some(found) = find_video_details(value) {
                    return Some(found);
                }
            }
            None
        }
        Value::Array(items) => items.iter().find_map(find_video_details),
        _ => None,
    }
}

#[tauri::command]
pub async fn yt_search(query: String) -> Result<Vec<YtVideo>, String> {
    let query = query.trim();
    if query.is_empty() {
        return Err("Пустой запрос".into());
    }
    if query.chars().count() > 200 {
        return Err("Слишком длинный запрос".into());
    }
    let url = format!(
        "https://www.youtube.com/results?search_query={}&hl=ru",
        percent_encode_query(query)
    );
    let html = fetch_page(&url).await?;
    let data = extract_initial_data(&html)
        .ok_or_else(|| "Не удалось разобрать результаты поиска YouTube".to_string())?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    collect_videos(&data, &mut out, &mut seen);
    out.truncate(15);
    if out.is_empty() {
        return Err("Поиск не дал результатов (страница может быть заблокирована или изменена)".into());
    }
    Ok(out)
}

#[tauri::command]
pub async fn yt_resolve(url: String) -> Result<YtVideo, String> {
    let id = extract_video_id(&url)
        .ok_or_else(|| "Не распознана ссылка YouTube — вставьте ссылку на видео".to_string())?;
    let watch = format!("https://www.youtube.com/watch?v={id}&hl=ru");
    let html = fetch_page(&watch).await?;
    let data = extract_initial_data(&html)
        .ok_or_else(|| "Не удалось получить информацию о видео".to_string())?;
    find_video_details(&data)
        .ok_or_else(|| "Не удалось получить информацию о видео (возможно, оно недоступно)".to_string())
}

/// A direct audio stream URL for a video, as handed out by a
/// Piped/Invidious instance (ultimately a googlevideo CDN link).
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct YtAudioStream {
    pub url: String,
    pub mime_type: String,
    pub bitrate: u64,
}

/// Public Piped API bases, tried in order. These instances rotate and
/// die regularly; the failover list (plus a wall-clock budget) is the
/// robustness strategy, mirroring how other clients ride them.
const PIPED_APIS: &[&str] = &[
    "https://pipedapi.kavin.rocks",
    "https://pipedapi.adminforge.de",
    "https://api.piped.private.coffee",
    "https://pipedapi.reallyaweso.me",
    "https://pipedapi.leptons.xyz",
];
const INVIDIOUS_APIS: &[&str] = &[
    "https://inv.nadeko.net",
    "https://invidious.f5.si",
    "https://yt.artemislena.eu",
    "https://inv.us.projectsegfau.lt",
    "https://invidious.nerdvpn.de",
    "https://iv.datura.network",
];

fn quality_bitrate(quality: &str) -> u64 {
    let digits: String = quality.chars().filter(|c| c.is_ascii_digit()).collect();
    digits.parse().unwrap_or(0)
}

/// Best audio format out of a Piped `/streams/{id}` response.
fn pick_piped_audio(v: &Value) -> Option<YtAudioStream> {
    let streams = v["audioStreams"].as_array()?;
    let mut best: Option<YtAudioStream> = None;
    for s in streams {
        let url = s["url"].as_str().unwrap_or("");
        if url.is_empty() {
            continue;
        }
        let mime = s["mimeType"].as_str().unwrap_or("");
        let format = s["format"].as_str().unwrap_or("");
        if !(mime.starts_with("audio/")
            || format.eq_ignore_ascii_case("M4A")
            || format.eq_ignore_ascii_case("WEBM")
            || format.eq_ignore_ascii_case("OPUS"))
        {
            continue;
        }
        let bitrate = s["bitrate"].as_u64().unwrap_or_else(|| {
            quality_bitrate(s["quality"].as_str().unwrap_or(""))
        });
        let cand = YtAudioStream {
            url: url.to_string(),
            mime_type: if mime.is_empty() {
                "audio/mp4".to_string()
            } else {
                mime.to_string()
            },
            bitrate,
        };
        if best.as_ref().map(|b| cand.bitrate > b.bitrate).unwrap_or(true) {
            best = Some(cand);
        }
    }
    best
}

/// Best audio format out of an Invidious `/api/v1/videos/{id}` response.
fn pick_invidious_audio(v: &Value) -> Option<YtAudioStream> {
    let formats = v["adaptiveFormats"].as_array()?;
    let mut best: Option<YtAudioStream> = None;
    for f in formats {
        let mime = f["type"].as_str().unwrap_or("");
        if !mime.starts_with("audio/") {
            continue;
        }
        let url = f["url"].as_str().unwrap_or("");
        if url.is_empty() {
            continue;
        }
        let cand = YtAudioStream {
            url: url.to_string(),
            mime_type: mime.to_string(),
            bitrate: f["bitrate"].as_u64().unwrap_or(0),
        };
        if best.as_ref().map(|b| cand.bitrate > b.bitrate).unwrap_or(true) {
            best = Some(cand);
        }
    }
    best
}

#[cfg(windows)]
const YTDLP_DOWNLOAD_URL: &str =
    "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe";
#[cfg(not(windows))]
const YTDLP_DOWNLOAD_URL: &str =
    "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp";
#[cfg(windows)]
const YTDLP_BIN_NAME: &str = "yt-dlp.exe";
#[cfg(not(windows))]
const YTDLP_BIN_NAME: &str = "yt-dlp";

fn yt_dlp_cache_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_cache_dir()
        .map(|d| d.join("tools").join(YTDLP_BIN_NAME))
        .map_err(|e| format!("Не удалось получить путь кэша: {e}"))
}

/// Download yt-dlp into the app cache on first use (and reuse it after).
/// YouTube extraction rots fast — yt-dlp is the maintained extractor, and
/// self-downloading it avoids bundling an 18 MB binary whose build would
/// be stale on arrival. Serialized so concurrent resolves don't race the
/// same file; writes go to a `.part` then rename.
async fn ensure_yt_dlp(app: &AppHandle) -> Result<PathBuf, String> {
    use std::sync::OnceLock;
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    let lock = LOCK.get_or_init(|| tokio::sync::Mutex::new(()));
    let _guard = lock.lock().await;
    let path = yt_dlp_cache_path(app)?;
    if let Ok(meta) = tokio::fs::metadata(&path).await {
        if meta.len() > 1_000_000 {
            return Ok(path);
        }
    }
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("Не удалось создать папку инструментов: {e}"))?;
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .user_agent(USER_AGENT)
        .build()
        .map_err(|e| format!("Не удалось создать HTTP-клиент: {e}"))?;
    let resp = client
        .get(YTDLP_DOWNLOAD_URL)
        .send()
        .await
        .map_err(|e| format!("Не удалось скачать yt-dlp: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Не удалось скачать yt-dlp: HTTP {}", resp.status()));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Не удалось скачать yt-dlp: {e}"))?;
    if bytes.len() < 1_000_000 {
        return Err("yt-dlp скачался некорректно (слишком маленький файл)".into());
    }
    let part = path.with_extension("part");
    tokio::fs::write(&part, &bytes)
        .await
        .map_err(|e| format!("Не удалось сохранить yt-dlp: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tokio::fs::set_permissions(&part, std::fs::Permissions::from_mode(0o755)).await;
    }
    tokio::fs::rename(&part, &path)
        .await
        .map_err(|e| format!("Не удалось установить yt-dlp: {e}"))?;
    Ok(path)
}

/// Warm the extractor at app start: make sure the yt-dlp binary is
/// downloaded into the cache ahead of the first track, so resolving a
/// stream never waits on an 18 MB download mid-queue. Fire-and-forget
/// from the client's init; a cached binary makes this a stat call.
#[tauri::command]
pub async fn yt_warmup(app: AppHandle) -> Result<(), String> {
    ensure_yt_dlp(&app).await.map(|_| ())
}

fn first_url_line(stdout: &[u8]) -> Option<String> {
    String::from_utf8_lossy(stdout)
        .lines()
        .map(|l| l.trim())
        .find(|l| l.starts_with("http"))
        .map(|l| l.to_string())
}

async fn resolve_with_yt_dlp(program: &Path, video_id: &str) -> Result<YtAudioStream, String> {
    let watch = format!("https://www.youtube.com/watch?v={video_id}");
    let mut cmd = tokio::process::Command::new(program);
    cmd.args([
        "--no-playlist",
        "--no-warnings",
        "--socket-timeout",
        "15",
        "-f",
        "bestaudio[ext=m4a]/bestaudio/best",
        "--get-url",
        &watch,
    ]);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: never flash a console
    let output = tokio::time::timeout(Duration::from_secs(60), cmd.output())
        .await
        .map_err(|_| "yt-dlp не ответил за 60 секунд".to_string())?
        .map_err(|e| format!("Не удалось запустить yt-dlp: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let tail: String = stderr.chars().rev().take(300).collect::<String>().chars().rev().collect();
        return Err(format!("yt-dlp: {}", tail.trim()));
    }
    let url = first_url_line(&output.stdout).ok_or("yt-dlp не вернул URL потока")?;
    let mime_type = if url.contains("audio%2Fwebm") || url.contains("mime=audio/webm") {
        "audio/webm"
    } else {
        "audio/mp4"
    };
    Ok(YtAudioStream {
        url,
        mime_type: mime_type.to_string(),
        bitrate: 0,
    })
}

/// Resolve a playable direct audio URL for `video_id`. Primary path is
/// yt-dlp (cached/downloaded binary, or one already on PATH) — the only
/// extractor that stays ahead of YouTube's challenges; the public
/// Piped/Invidious instance lists are the fallback. This bypasses the
/// official player's embed restrictions (error 150/101).
#[tauri::command]
#[allow(unused_assignments)]
pub async fn yt_audio_url(app: AppHandle, video_id: String) -> Result<YtAudioStream, String> {
    if video_id.len() != 11 || !video_id.bytes().all(is_video_id_char) {
        return Err("Некорректный id видео".into());
    }
    let mut last_err = "нет ответа".to_string();
    // 1) yt-dlp already cached from a previous resolve/download.
    if let Ok(cached) = yt_dlp_cache_path(&app) {
        if cached.exists() {
            match resolve_with_yt_dlp(&cached, &video_id).await {
                Ok(audio) => return Ok(audio),
                Err(e) => last_err = e,
            }
        }
    }
    // 2) yt-dlp already installed on PATH (dev machines).
    match resolve_with_yt_dlp(Path::new("yt-dlp"), &video_id).await {
        Ok(audio) => return Ok(audio),
        Err(e) => last_err = e,
    }
    // 3) Download yt-dlp into the app cache and retry with it.
    match ensure_yt_dlp(&app).await {
        Ok(binary) => match resolve_with_yt_dlp(&binary, &video_id).await {
            Ok(audio) => return Ok(audio),
            Err(e) => last_err = e,
        },
        Err(e) => last_err = e,
    }
    // 4) Public instances (flaky, bounded by an overall deadline).
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .user_agent(USER_AGENT)
        .build()
        .map_err(|e| format!("Не удалось создать HTTP-клиент: {e}"))?;
    let deadline = std::time::Instant::now() + Duration::from_secs(25);

    let fetch_json = |url: String| {
        let client = client.clone();
        async move {
            let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
            if !resp.status().is_success() {
                return Err(format!("HTTP {}", resp.status()));
            }
            let text = resp.text().await.map_err(|e| e.to_string())?;
            serde_json::from_str::<Value>(&text).map_err(|e| format!("bad json: {e}"))
        }
    };

    for base in PIPED_APIS {
        if std::time::Instant::now() > deadline {
            break;
        }
        match fetch_json(format!("{base}/streams/{video_id}")).await {
            Ok(v) => {
                if let Some(audio) = pick_piped_audio(&v) {
                    return Ok(audio);
                }
                last_err = format!("{base}: нет аудиопотоков");
            }
            Err(e) => last_err = format!("{base}: {e}"),
        }
    }
    for base in INVIDIOUS_APIS {
        if std::time::Instant::now() > deadline {
            break;
        }
        match fetch_json(format!("{base}/api/v1/videos/{video_id}")).await {
            Ok(v) => {
                if let Some(audio) = pick_invidious_audio(&v) {
                    return Ok(audio);
                }
                last_err = format!("{base}: нет аудиопотоков");
            }
            Err(e) => last_err = format!("{base}: {e}"),
        }
    }
    Err(format!(
        "Не удалось получить аудиопоток (все инстансы недоступны; последнее: {last_err})"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extracts_ids_from_links() {
        assert_eq!(
            extract_video_id("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            extract_video_id("https://youtu.be/dQw4w9WgXcQ?si=xyz").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(
            extract_video_id("https://www.youtube.com/shorts/dQw4w9WgXcQ").as_deref(),
            Some("dQw4w9WgXcQ")
        );
        assert_eq!(extract_video_id("dQw4w9WgXcQ").as_deref(), Some("dQw4w9WgXcQ"));
        assert_eq!(extract_video_id("https://example.com/nothing"), None);
        assert_eq!(extract_video_id(""), None);
    }

    #[test]
    fn parses_durations() {
        assert_eq!(parse_duration_text("3:45"), Some(225));
        assert_eq!(parse_duration_text("1:02:03"), Some(3723));
        assert_eq!(parse_duration_text("45"), Some(45));
        assert_eq!(parse_duration_text("LIVE"), None);
        assert_eq!(parse_duration_text(""), None);
    }

    #[test]
    fn collect_videos_from_fixture() {
        let data = json!({
            "contents": {"items": [
                {"videoRenderer": {
                    "videoId": "dQw4w9WgXcQ",
                    "title": {"runs": [{"text": "Rick { } \"Rolled\""}]},
                    "ownerText": {"runs": [{"text": "Rick Astley"}]},
                    "lengthText": {"simpleText": "3:33"}
                }},
                {"videoRenderer": {
                    "videoId": "dQw4w9WgXcQ",
                    "title": {"runs": [{"text": "dup"}]},
                    "lengthText": {"simpleText": "3:33"}
                }},
                {"videoRenderer": {
                    "videoId": "abc-DEF_123",
                    "title": {"simpleText": "No owner"},
                    "lengthText": {"simpleText": "LIVE"}
                }}
            ]}
        });
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        collect_videos(&data, &mut out, &mut seen);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].duration_sec, 213);
        assert_eq!(out[0].channel, "Rick Astley");
        assert!(out[0].thumbnail.ends_with("/dQw4w9WgXcQ/hqdefault.jpg"));
    }

    #[test]
    fn initial_data_brace_matching() {
        let html = r#"var ytInitialData = {"a":{"b":"} tricky \" }"}};var x=1;"#;
        let v = extract_initial_data(html).expect("parsed");
        assert_eq!(v["a"]["b"], "} tricky \" }");
    }

    #[test]
    fn picks_best_piped_audio() {
        let v = json!({"audioStreams": [
            {"url": "https://x/low", "format": "M4A", "quality": "48kbps", "mimeType": "audio/mp4"},
            {"url": "https://x/high", "format": "M4A", "quality": "128kbps", "mimeType": "audio/mp4"},
            {"url": "https://x/video", "format": "MP4", "quality": "720p", "mimeType": "video/mp4"}
        ]});
        let best = pick_piped_audio(&v).expect("audio");
        assert_eq!(best.url, "https://x/high");
        assert_eq!(best.bitrate, 128);
        assert!(pick_piped_audio(&json!({"audioStreams": []})).is_none());
    }

    #[test]
    fn picks_best_invidious_audio() {
        let v = json!({"adaptiveFormats": [
            {"url": "https://x/v", "type": "video/mp4", "bitrate": 1000},
            {"url": "https://x/a-low", "type": "audio/webm", "bitrate": 64},
            {"url": "https://x/a-high", "type": "audio/mp4", "bitrate": 128}
        ]});
        let best = pick_invidious_audio(&v).expect("audio");
        assert_eq!(best.url, "https://x/a-high");
        assert_eq!(best.bitrate, 128);
    }

    #[test]
    fn first_url_line_picks_stream_url() {
        let out = b"some warning\nhttps://rr1.googlevideo.com/videoplayback?x=1\nhttps://second.example/\n";
        assert_eq!(
            first_url_line(out).as_deref(),
            Some("https://rr1.googlevideo.com/videoplayback?x=1")
        );
        assert_eq!(first_url_line(b"no urls here"), None);
    }
}
