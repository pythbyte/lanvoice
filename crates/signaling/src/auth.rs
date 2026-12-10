//! Account storage + authentication groundwork (see ACCOUNTS.md).
//!
//! Deliberately boring first cut for a single cheap VPS:
//! - SQLite file (WAL) behind one mutex. Registration/login rates are tiny;
//!   if this ever becomes hot, swap the two functions below for a pool.
//! - Passwords: Argon2id PHC strings, never stored or logged in plain text.
//! - Sessions: one opaque bearer token per login, stored SHA-256 hashed.
//!   Password hashing runs in `spawn_blocking` behind a per-IP rate
//!   limiter (see the handlers below). TODO (production hardening):
//!   split into short-lived access token + rotating refresh token, add
//!   email verification / password reset.
//! - Avatars are NOT stored here: only metadata (hash/mime/size). The bytes
//!   live on client machines and travel peer-to-peer / relayed chunk-wise
//!   (see the avatar protocol in lib.rs and ACCOUNTS.md).

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

use argon2::{
    password_hash::{PasswordHash, SaltString},
    Argon2, PasswordHasher, PasswordVerifier,
};
use axum::{
    extract::{ConnectInfo, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::AppState;

pub const SESSION_TTL_SECS: i64 = 30 * 24 * 3600;
/// Matches the room server's avatar cap (data-URL string length there).
const MAX_AVATAR_SIZE: i64 = 60_000;
const AVATAR_MIMES: [&str; 2] = ["image/webp", "image/jpeg"];

const SCHEMA: &str = "
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
    user_id       TEXT PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    display_name  TEXT NOT NULL DEFAULT '',
    about         TEXT NOT NULL DEFAULT '',
    avatar_hash   TEXT,
    avatar_mime   TEXT,
    avatar_size   INTEGER,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash   TEXT PRIMARY KEY,
    user_id      TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
";

const USER_COLS: &str = "user_id, username, email, password_hash, display_name, \
    about, avatar_hash, avatar_mime, avatar_size, created_at, updated_at";

type ApiErr = (StatusCode, String);

fn json_err(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({"error": message}))).into_response()
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Lowercase hex SHA-256 of `bytes` (session tokens, avatar identity).
pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut buf);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// UUIDv4-shaped random id from OS randomness (no uuid dependency).
fn new_user_id() -> String {
    let mut b = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

pub fn valid_username(s: &str) -> bool {
    (3..=32).contains(&s.chars().count())
        && s.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

pub fn valid_email(s: &str) -> bool {
    if s.len() > 254 || s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    let mut parts = s.split('@');
    let (local, domain) = match (parts.next(), parts.next(), parts.next()) {
        (Some(l), Some(d), None) => (l, d),
        _ => return false,
    };
    !local.is_empty()
        && local.len() <= 64
        && !domain.is_empty()
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
}

fn valid_password(s: &str) -> bool {
    (10..=256).contains(&s.chars().count())
}

pub(crate) fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn clean_about(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_control())
        .take(280)
        .collect::<String>()
        .trim()
        .to_string()
}

fn hash_password(password: &str) -> Result<String, ApiErr> {
    let salt = SaltString::generate(&mut rand::thread_rng());
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "hashing failed".into()))
}

/// Precomputed Argon2id hash used to equalize login timing when the
/// account does not exist: without it, "no such user" answers instantly
/// while "wrong password" costs a full Argon2 verify, leaking which
/// accounts exist despite the identical error message.
fn dummy_password_hash() -> &'static str {
    static DUMMY: OnceLock<String> = OnceLock::new();
    DUMMY.get_or_init(|| {
        hash_password("lanvoice-timing-equalization-dummy")
            .unwrap_or_else(|_| "not-a-valid-phc-string".to_string())
    })
}

fn verify_password(password: &str, stored: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(stored) else {
        return false;
    };
    Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok()
}

#[derive(Clone, Debug)]
pub(crate) struct UserRow {
    pub(crate) user_id: String,
    username: String,
    email: String,
    password_hash: String,
    display_name: String,
    about: String,
    avatar_hash: Option<String>,
    avatar_mime: Option<String>,
    avatar_size: Option<i64>,
    created_at: i64,
    updated_at: i64,
}

/// Public profile wire shape. `email` is only populated on the caller's own
/// profile responses; other users' profiles never carry it.
#[derive(Serialize, Clone, Debug)]
pub struct ProfileOut {
    pub user_id: String,
    pub username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    pub display_name: String,
    pub about: String,
    pub avatar_hash: Option<String>,
    pub avatar_mime: Option<String>,
    pub avatar_size: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl UserRow {
    fn profile(&self, own: bool) -> ProfileOut {
        ProfileOut {
            user_id: self.user_id.clone(),
            username: self.username.clone(),
            email: own.then(|| self.email.clone()),
            display_name: self.display_name.clone(),
            about: self.about.clone(),
            avatar_hash: self.avatar_hash.clone(),
            avatar_mime: self.avatar_mime.clone(),
            avatar_size: self.avatar_size,
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

#[derive(Deserialize)]
pub struct RegisterReq {
    pub username: String,
    pub email: String,
    pub password: String,
    #[serde(default)]
    pub display_name: Option<String>,
}

#[derive(Deserialize)]
pub struct LoginReq {
    /// Username or email.
    pub login: String,
    pub password: String,
}

/// Deserialize an `Option<Option<T>>` field: absent stays `None` (via
/// `default`), present `null` becomes `Some(None)` (clear), present
/// value `Some(Some(v))`. Plain derived `Option<Option<T>>` collapses
/// an explicit JSON null into the outer `None`, making "clear"
/// indistinguishable from "unchanged" on the wire.
fn opt_opt<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Profile patch: absent field = unchanged, explicit null = clear
/// (only meaningful for the avatar triple).
#[derive(Deserialize)]
pub struct ProfilePatch {
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub about: Option<String>,
    #[serde(default, deserialize_with = "opt_opt")]
    pub avatar_hash: Option<Option<String>>,
    #[serde(default, deserialize_with = "opt_opt")]
    pub avatar_mime: Option<Option<String>>,
    #[serde(default, deserialize_with = "opt_opt")]
    pub avatar_size: Option<Option<i64>>,
}

#[derive(Serialize, Debug)]
pub struct AuthOut {
    pub token: String,
    pub user: ProfileOut,
}

pub struct AuthDb {
    conn: Mutex<Connection>,
}

impl AuthDb {
    pub fn open(path: &str) -> Result<Self, String> {
        let conn = Connection::open(path).map_err(|e| e.to_string())?;
        Self::init(&conn)?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    #[cfg(test)]
    fn open_memory() -> Self {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        Self::init(&conn).expect("schema");
        Self {
            conn: Mutex::new(conn),
        }
    }

    fn init(conn: &Connection) -> Result<(), String> {
        conn.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
        conn.pragma_update(None, "journal_mode", "WAL")
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Connection>, ApiErr> {
        self.conn
            .lock()
            .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "db locked".into()))
    }

    fn query_user(conn: &Connection, where_clause: &str, arg: &str) -> Option<UserRow> {
        // where_clause is always a compile-time literal in this module.
        let sql = format!("SELECT {USER_COLS} FROM users WHERE {where_clause}");
        conn.query_row(&sql, params![arg], row_to_user)
            .optional()
            .ok()
            .flatten()
    }

    pub fn register(&self, req: &RegisterReq) -> Result<AuthOut, ApiErr> {
        let username = req.username.trim().to_lowercase();
        let email = req.email.trim().to_lowercase();
        if !valid_username(&username) {
            return Err((StatusCode::BAD_REQUEST, "invalid username".into()));
        }
        if !valid_email(&email) {
            return Err((StatusCode::BAD_REQUEST, "invalid email".into()));
        }
        if !valid_password(&req.password) {
            return Err((
                StatusCode::BAD_REQUEST,
                "password must be at least 10 characters".into(),
            ));
        }
        let display_name = req
            .display_name
            .as_deref()
            .map(crate::clean_name)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| username.clone());
        // CPU-bound (~100ms): callers in async handlers run this on a
        // blocking thread (see `register` below); the per-IP auth
        // limiter in the handlers bounds the total hashing work.
        let password_hash = hash_password(&req.password)?;
        let user_id = new_user_id();
        let now = now_unix();
        {
            let conn = self.lock()?;
            conn.execute(
                "INSERT INTO users (user_id, username, email, password_hash, \
                 display_name, about, created_at, updated_at) \
                 VALUES (?1, ?2, ?3, ?4, ?5, '', ?6, ?6)",
                params![user_id, username, email, password_hash, display_name, now],
            )
            .map_err(|e| {
                if e.to_string().contains("UNIQUE") {
                    (
                        StatusCode::CONFLICT,
                        "username or email already taken".into(),
                    )
                } else {
                    (StatusCode::INTERNAL_SERVER_ERROR, "db error".into())
                }
            })?;
        }
        let user = self
            .row_by_id(&user_id)
            .ok_or((StatusCode::INTERNAL_SERVER_ERROR, "db error".into()))?;
        let token = self.create_session(&user_id)?;
        Ok(AuthOut {
            token,
            user: user.profile(true),
        })
    }

    pub fn login(&self, req: &LoginReq) -> Result<AuthOut, ApiErr> {
        let login = req.login.trim().to_lowercase();
        let found = {
            let conn = self.lock()?;
            Self::query_user(&conn, "username = ?1 COLLATE NOCASE", &login)
                .or_else(|| Self::query_user(&conn, "email = ?1 COLLATE NOCASE", &login))
        };
        let Some(user) = found else {
            // Burn one Argon2 verify so missing-user and wrong-password
            // logins take the same time (no account enumeration).
            let _ = verify_password(&req.password, dummy_password_hash());
            return Err((StatusCode::UNAUTHORIZED, "invalid credentials".into()));
        };
        // Same generic error for a wrong password (no user enumeration).
        if !verify_password(&req.password, &user.password_hash) {
            return Err((StatusCode::UNAUTHORIZED, "invalid credentials".into()));
        }
        let token = self.create_session(&user.user_id)?;
        Ok(AuthOut {
            token,
            user: user.profile(true),
        })
    }

    fn create_session(&self, user_id: &str) -> Result<String, ApiErr> {
        let token = random_hex(32);
        let now = now_unix();
        let conn = self.lock()?;
        conn.execute(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at, \
             last_used_at) VALUES (?1, ?2, ?3, ?4, ?3)",
            params![sha256_hex(token.as_bytes()), user_id, now, now + SESSION_TTL_SECS],
        )
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "db error".into()))?;
        Ok(token)
    }

    pub(crate) fn user_by_token(&self, token: &str) -> Option<UserRow> {
        let now = now_unix();
        let conn = self.lock().ok()?;
        let user = conn
            .query_row(
                // Qualified columns: user_id exists in both tables.
                "SELECT u.user_id, u.username, u.email, u.password_hash, \
                 u.display_name, u.about, u.avatar_hash, u.avatar_mime, \
                 u.avatar_size, u.created_at, u.updated_at \
                 FROM users u JOIN sessions s ON s.user_id = u.user_id \
                 WHERE s.token_hash = ?1 AND s.expires_at > ?2",
                params![sha256_hex(token.as_bytes()), now],
                row_to_user,
            )
            .optional()
            .ok()
            .flatten()?;
        let _ = conn.execute(
            "UPDATE sessions SET last_used_at = ?1 WHERE token_hash = ?2",
            params![now, sha256_hex(token.as_bytes())],
        );
        Some(user)
    }

    pub fn delete_session(&self, token: &str) {
        if let Ok(conn) = self.lock() {
            let _ = conn.execute(
                "DELETE FROM sessions WHERE token_hash = ?1",
                params![sha256_hex(token.as_bytes())],
            );
        }
    }

    fn row_by_id(&self, user_id: &str) -> Option<UserRow> {
        let conn = self.lock().ok()?;
        Self::query_user(&conn, "user_id = ?1", user_id)
    }

    pub fn public_profile(&self, user_id: &str) -> Option<ProfileOut> {
        self.row_by_id(user_id).map(|u| u.profile(false))
    }

    pub fn own_profile(&self, user_id: &str) -> Option<ProfileOut> {
        self.row_by_id(user_id).map(|u| u.profile(true))
    }

    pub fn update_profile(&self, user_id: &str, patch: &ProfilePatch) -> Result<ProfileOut, ApiErr> {
        let conn = self.lock()?;
        let mut user = Self::query_user(&conn, "user_id = ?1", user_id)
            .ok_or((StatusCode::NOT_FOUND, "user not found".into()))?;
        if let Some(name) = &patch.display_name {
            user.display_name = crate::clean_name(name);
        }
        if let Some(about) = &patch.about {
            user.about = clean_about(about);
        }
        if let Some(v) = &patch.avatar_hash {
            user.avatar_hash = v.clone();
        }
        if let Some(v) = &patch.avatar_mime {
            user.avatar_mime = v.clone();
        }
        if let Some(v) = &patch.avatar_size {
            user.avatar_size = *v;
        }
        // Avatar metadata is all-or-nothing: a hash without mime/size (or
        // leftovers after clearing one field) would make clients fetch
        // bytes that do not match the advertised identity.
        match (&user.avatar_hash, &user.avatar_mime, user.avatar_size) {
            (None, None, None) => {}
            (Some(hash), Some(mime), Some(size))
                if is_hex64(hash)
                    && AVATAR_MIMES.contains(&mime.as_str())
                    && (1..=MAX_AVATAR_SIZE).contains(&size) => {}
            _ => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "avatar_hash/avatar_mime/avatar_size must be valid together \
                     (64-hex hash, image/webp|image/jpeg, 1..=60000 bytes)"
                        .into(),
                ))
            }
        }
        let now = now_unix();
        conn.execute(
            "UPDATE users SET display_name = ?1, about = ?2, avatar_hash = ?3, \
             avatar_mime = ?4, avatar_size = ?5, updated_at = ?6 WHERE user_id = ?7",
            params![
                user.display_name,
                user.about,
                user.avatar_hash,
                user.avatar_mime,
                user.avatar_size,
                now,
                user_id
            ],
        )
        .map_err(|_| (StatusCode::INTERNAL_SERVER_ERROR, "db error".into()))?;
        user.updated_at = now;
        Ok(user.profile(true))
    }
}

fn row_to_user(row: &rusqlite::Row<'_>) -> rusqlite::Result<UserRow> {
    Ok(UserRow {
        user_id: row.get(0)?,
        username: row.get(1)?,
        email: row.get(2)?,
        password_hash: row.get(3)?,
        display_name: row.get(4)?,
        about: row.get(5)?,
        avatar_hash: row.get(6)?,
        avatar_mime: row.get(7)?,
        avatar_size: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

fn auth_db(st: &AppState) -> Result<Arc<AuthDb>, Response> {
    st.auth_db()
        .ok_or_else(|| json_err(StatusCode::SERVICE_UNAVAILABLE, "auth not configured"))
}

fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let value = headers.get("authorization")?.to_str().ok()?;
    value
        .strip_prefix("Bearer ")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
}

fn require_user(st: &AppState, headers: &HeaderMap) -> Result<UserRow, Response> {
    let db = auth_db(st)?;
    let token = bearer_token(headers)
        .ok_or_else(|| json_err(StatusCode::UNAUTHORIZED, "missing token"))?;
    db.user_by_token(&token)
        .ok_or_else(|| json_err(StatusCode::UNAUTHORIZED, "invalid token"))
}

/// Per-IP budget check shared by the expensive auth handlers.
fn auth_rate_ok(st: &AppState, headers: &HeaderMap, addr: SocketAddr) -> bool {
    st.allow_auth(&crate::client_ip(headers, addr))
}

pub async fn register(
    State(st): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<RegisterReq>,
) -> Response {
    let db = match auth_db(&st) {
        Ok(db) => db,
        Err(e) => return e,
    };
    if !auth_rate_ok(&st, &headers, addr) {
        return json_err(
            StatusCode::TOO_MANY_REQUESTS,
            "too many auth attempts, try again later",
        );
    }
    // Argon2 hashing is CPU-bound (~100ms): keep it off the async
    // worker threads.
    match tokio::task::spawn_blocking(move || db.register(&req)).await {
        Ok(Ok(out)) => (StatusCode::CREATED, Json(out)).into_response(),
        Ok(Err((status, msg))) => json_err(status, &msg),
        Err(_) => json_err(StatusCode::INTERNAL_SERVER_ERROR, "db error"),
    }
}

pub async fn login(
    State(st): State<Arc<AppState>>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<LoginReq>,
) -> Response {
    let db = match auth_db(&st) {
        Ok(db) => db,
        Err(e) => return e,
    };
    if !auth_rate_ok(&st, &headers, addr) {
        return json_err(
            StatusCode::TOO_MANY_REQUESTS,
            "too many auth attempts, try again later",
        );
    }
    match tokio::task::spawn_blocking(move || db.login(&req)).await {
        Ok(Ok(out)) => Json(out).into_response(),
        Ok(Err((status, msg))) => json_err(status, &msg),
        Err(_) => json_err(StatusCode::INTERNAL_SERVER_ERROR, "db error"),
    }
}

pub async fn logout(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if let Ok(db) = auth_db(&st) {
        if let Some(token) = bearer_token(&headers) {
            db.delete_session(&token);
        }
    }
    Json(json!({"status": "ok"})).into_response()
}

pub async fn me(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    match require_user(&st, &headers) {
        Ok(user) => Json(user.profile(true)).into_response(),
        Err(e) => e,
    }
}

pub async fn update_me(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(patch): Json<ProfilePatch>,
) -> Response {
    let user = match require_user(&st, &headers) {
        Ok(u) => u,
        Err(e) => return e,
    };
    let db = match auth_db(&st) {
        Ok(db) => db,
        Err(e) => return e,
    };
    match db.update_profile(&user.user_id, &patch) {
        Ok(profile) => Json(profile).into_response(),
        Err((status, msg)) => json_err(status, &msg),
    }
}

/// Public profile by global user_id. Never includes the email.
pub async fn get_user(State(st): State<Arc<AppState>>, Path(user_id): Path<String>) -> Response {
    let db = match auth_db(&st) {
        Ok(db) => db,
        Err(e) => return e,
    };
    match db.public_profile(&user_id) {
        Some(profile) => Json(profile).into_response(),
        None => json_err(StatusCode::NOT_FOUND, "user not found"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validation_helpers() {
        assert!(valid_username("alice_1"));
        assert!(!valid_username("ab"));
        assert!(!valid_username("Alice")); // lowercased by callers first
        assert!(!valid_username("a b"));
        assert!(valid_email("a@b.co"));
        assert!(!valid_email("a@localhost"));
        assert!(!valid_email("a@@b.co"));
        assert!(is_hex64(&"a".repeat(64)));
        assert!(!is_hex64("xyz"));
    }

    #[test]
    fn register_login_and_profile_roundtrip() {
        let db = AuthDb::open_memory();
        let out = db
            .register(&RegisterReq {
                username: "Alice".into(),
                email: "Alice@Example.CO".into(),
                password: "correct horse battery".into(),
                display_name: None,
            })
            .expect("register");
        assert_eq!(out.user.username, "alice");
        assert_eq!(out.user.email.as_deref(), Some("alice@example.co"));
        let uid = out.user.user_id.clone();

        let dup = db.register(&RegisterReq {
            username: "alice".into(),
            email: "other@example.co".into(),
            password: "correct horse battery".into(),
            display_name: None,
        });
        assert_eq!(dup.unwrap_err().0, StatusCode::CONFLICT);

        let by_email = db
            .login(&LoginReq {
                login: "alice@example.co".into(),
                password: "correct horse battery".into(),
            })
            .expect("login by email");
        assert_eq!(by_email.user.user_id, uid);
        assert!(db
            .login(&LoginReq {
                login: "alice".into(),
                password: "wrong password!".into(),
            })
            .is_err());

        let me = db.user_by_token(&out.token).expect("token works");
        assert_eq!(me.user_id, uid);
        assert_eq!(db.public_profile(&uid).unwrap().email, None);

        let hash = "a".repeat(64);
        let updated = db
            .update_profile(
                &uid,
                &ProfilePatch {
                    display_name: Some("Alice Liddell".into()),
                    about: Some("curiouser".into()),
                    avatar_hash: Some(Some(hash.clone())),
                    avatar_mime: Some(Some("image/webp".into())),
                    avatar_size: Some(Some(42_000)),
                },
            )
            .expect("update profile");
        assert_eq!(updated.avatar_hash.as_deref(), Some(hash.as_str()));
        assert_eq!(updated.display_name, "Alice Liddell");

        // Wire shape: explicit JSON null must deserialize as "clear"
        // (Some(None)), not as "absent" (None) — otherwise clients can
        // never remove a server-side avatar hash.
        let wire: ProfilePatch =
            serde_json::from_str(r#"{"avatar_hash":null,"avatar_size":42000}"#).expect("json");
        assert_eq!(wire.avatar_hash, Some(None));
        assert_eq!(wire.avatar_mime, None);
        assert_eq!(wire.avatar_size, Some(Some(42000)));

        // Half-cleared avatar triple is rejected, not silently stored.
        let bad = db.update_profile(
            &uid,
            &ProfilePatch {
                display_name: None,
                about: None,
                avatar_hash: Some(None),
                avatar_mime: None,
                avatar_size: None,
            },
        );
        assert_eq!(bad.unwrap_err().0, StatusCode::BAD_REQUEST);
    }
}
