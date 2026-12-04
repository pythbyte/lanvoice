use crate::state::{AppState, Files};
use axum::{
    extract::{Path as UrlPath, Request, State as AxState},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use futures_util::StreamExt;
use protocol::FileOffer;
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::{io::AsyncWriteExt, net::TcpListener};
use tower::ServiceExt;
use tower_http::services::ServeFile;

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

async fn serve_file(
    AxState(files): AxState<Files>,
    UrlPath(token): UrlPath<String>,
    req: Request,
) -> Response {
    let path = files.lock().unwrap().get(&token).cloned();
    match path {
        Some(path) => ServeFile::new(path).oneshot(req).await.into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn ensure_server(state: &AppState) -> Result<u16, String> {
    state
        .file_port
        .get_or_try_init(|| async {
            let listener = TcpListener::bind("0.0.0.0:0")
                .await
                .map_err(|e| e.to_string())?;
            let port = listener.local_addr().map_err(|e| e.to_string())?.port();
            let app = Router::new()
                .route("/f/:token", get(serve_file))
                .with_state(state.files.clone());
            tauri::async_runtime::spawn(async move {
                let _ = axum::serve(listener, app).await;
            });
            Ok::<u16, String>(port)
        })
        .await
        .copied()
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
    let port = ensure_server(&state).await?;
    let token = uuid::Uuid::new_v4().simple().to_string();
    state
        .files
        .lock()
        .unwrap()
        .insert(token.clone(), PathBuf::from(&path));
    Ok(FileOffer {
        id: token.clone(),
        from: String::new(),
        name,
        size: meta.len(),
        url: format!("http://{ip}:{port}/f/{token}"),
    })
}

fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let clean = Path::new(name)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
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

async fn stream_to(
    app: &AppHandle,
    id: &str,
    url: &str,
    target: &Path,
) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())?;
    let response = client.get(url).send().await.map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("Сервер ответил {}", response.status()));
    }
    let total = response.content_length().unwrap_or(0);
    let mut file = tokio::fs::File::create(target)
        .await
        .map_err(|e| e.to_string())?;
    let mut body = response.bytes_stream();
    let mut received = 0u64;
    let mut last = Instant::now();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|e| e.to_string())?;
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        received += chunk.len() as u64;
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
    let _ = app.emit(
        "file-progress",
        Progress {
            id: id.to_string(),
            received,
            total: received,
        },
    );
    Ok(())
}

#[tauri::command]
pub async fn download_file(
    app: AppHandle,
    id: String,
    url: String,
    name: String,
) -> Result<String, String> {
    let dir = app
        .path()
        .download_dir()
        .map_err(|e| e.to_string())?
        .join("LanVoice");
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    let target = unique_path(&dir, &name);
    match stream_to(&app, &id, &url, &target).await {
        Ok(()) => {
            let path = target.to_string_lossy().into_owned();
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
            let _ = tokio::fs::remove_file(&target).await;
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
