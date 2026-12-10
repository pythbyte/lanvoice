import { DEFAULT_SIGNALING_URL, settings } from './settings';
import { writable } from './store';

/**
 * Account groundwork (see crates/signaling/ACCOUNTS.md): REST client for
 * register/login/profile, the session token, and the local avatar cache.
 *
 * Avatars are deliberately NOT uploaded to the server: the owner's
 * client keeps the data-URL locally, the server only stores its SHA-256
 * (plus mime/size). Other clients load bytes peer-to-peer — in the same
 * room via the existing Hello/PeerInfo flow, across rooms via the
 * chunked relay through signaling — verify the hash, and cache the
 * avatar here keyed by global user_id.
 */

export interface AccountProfile {
  user_id: string;
  username: string;
  /** Only present on the caller's own profile. */
  email?: string;
  display_name: string;
  about: string;
  avatar_hash: string | null;
  avatar_mime: string | null;
  avatar_size: number | null;
  created_at: number;
  updated_at: number;
}

export interface AuthSession {
  token: string;
  user: AccountProfile;
}

const TOKEN_KEY = 'lanvoice.accountToken.v1';
const AVATAR_CACHE_KEY = 'lanvoice.avatarCache.v1';

/** TODO: move the token into Tauri-side storage; localStorage is the
 * same place TURN credentials already live (see AUDIT_REPORT S4). */
function loadToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export const accountToken = writable<string | null>(loadToken());
accountToken.subscribe((v) => {
  try {
    if (v) localStorage.setItem(TOKEN_KEY, v);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Storage unavailable: session just does not persist.
  }
});

/** HTTP base of the signaling server (`wss://h/signal` -> `https://h`),
 * mirroring signalingHttpBase() in signaling.ts. */
function accountBase(): string {
  try {
    const u = new URL(DEFAULT_SIGNALING_URL);
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    u.pathname = u.pathname.replace(/\/signal\/?$/, '');
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

async function authFetch(path: string, init?: RequestInit): Promise<unknown> {
  const token = accountToken.get();
  const res = await fetch(`${accountBase()}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers
    }
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = (await res.json()) as { error?: unknown };
      if (typeof j.error === 'string') msg = j.error;
    } catch {
      // Non-JSON error body: keep the status text.
    }
    const err = new Error(msg) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return res.json();
}

export async function registerAccount(
  username: string,
  email: string,
  password: string,
  displayName?: string
): Promise<AuthSession> {
  const data = (await authFetch('/auth/register', {
    method: 'POST',
    body: JSON.stringify({ username, email, password, display_name: displayName ?? null })
  })) as AuthSession;
  accountToken.set(data.token);
  return data;
}

export async function loginAccount(login: string, password: string): Promise<AuthSession> {
  const data = (await authFetch('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ login, password })
  })) as AuthSession;
  accountToken.set(data.token);
  return data;
}

export async function logoutAccount(): Promise<void> {
  try {
    await authFetch('/auth/logout', { method: 'POST' });
  } catch {
    // Server-side session may already be gone; local logout proceeds.
  }
  accountToken.set(null);
}

/** Russian rendering of server auth errors (+ network failure). */
export function humanAuthError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if ((e as { status?: number })?.status === 429 || msg.includes('too many auth attempts'))
    return 'Слишком много попыток входа. Подождите минуту и попробуйте снова';
  if (msg.includes('already taken')) return 'Это имя пользователя или email уже занято';
  if (msg.includes('invalid username'))
    return 'Имя пользователя: 3–32 символа — латиница, цифры и нижнее подчёркивание';
  if (msg.includes('invalid email')) return 'Проверьте адрес электронной почты';
  if (msg.includes('at least 10')) return 'Пароль должен быть не короче 10 символов';
  if (msg.includes('invalid credentials')) return 'Неверный логин или пароль';
  if (msg.includes('auth not configured'))
    return 'Сервер аккаунтов ещё не настроен. Можно продолжить без аккаунта';
  if (msg.includes('Failed to fetch') || msg.includes('NetworkError'))
    return 'Не удалось подключиться к серверу аккаунтов. Проверьте интернет или продолжите без аккаунта';
  return msg;
}

export async function fetchMyProfile(): Promise<AccountProfile> {
  return (await authFetch('/auth/me')) as AccountProfile;
}

export async function updateMyProfile(patch: {
  display_name?: string;
  about?: string;
  avatar_hash?: string | null;
  avatar_mime?: string | null;
  avatar_size?: number | null;
}): Promise<AccountProfile> {
  return (await authFetch('/auth/me', {
    method: 'PATCH',
    body: JSON.stringify(patch)
  })) as AccountProfile;
}

export async function fetchUserProfile(userId: string): Promise<AccountProfile> {
  return (await authFetch(`/auth/users/${encodeURIComponent(userId)}`)) as AccountProfile;
}

/** Fold a server profile into local settings: this is where the global
 * user_id enters the identity system (see stableIdentity in settings).
 * Local name/about survive when the server has none; the avatar itself
 * is never overwritten — it stays the local data-URL and only its hash
 * is synced to the server profile. */
export function applyAccountProfile(user: AccountProfile): void {
  const cur = settings.get();
  settings.set({
    ...cur,
    accountUserId: user.user_id,
    accountUsername: user.username,
    accountEmail: user.email ?? cur.accountEmail,
    name: user.display_name || cur.name,
    about: user.about || cur.about
  });
}

function clearAccountFields(): void {
  const cur = settings.get();
  if (!cur.accountUserId) return;
  settings.set({ ...cur, accountUserId: '', accountUsername: '', accountEmail: '' });
}

/** Push local name/about/avatar-metadata to the server profile.
 * Avatar bytes never leave this machine — only hash/mime/size. */
export async function syncAccountProfile(): Promise<void> {
  const s = settings.get();
  if (!s.accountUserId || !accountToken.get()) return;
  let avatarHash: string | null = null;
  let avatarMime: string | null = null;
  let avatarSize: number | null = null;
  if (s.avatar) {
    avatarHash = await avatarHashOf(s.avatar);
    avatarMime = s.avatar.slice(5, s.avatar.indexOf(';'));
    avatarSize = s.avatar.length;
  }
  await updateMyProfile({
    display_name: s.name,
    about: s.about,
    avatar_hash: avatarHash,
    avatar_mime: avatarMime,
    avatar_size: avatarSize
  });
}

/** Restore the account from the stored token (called once on startup).
 * A 401 means the session is gone for good: drop token + account
 * fields and fall back to guest identity. Network errors keep the
 * stored session for the next launch. */
export async function restoreAccountSession(): Promise<void> {
  if (!accountToken.get()) return;
  try {
    applyAccountProfile(await fetchMyProfile());
  } catch (e) {
    if ((e as { status?: number }).status === 401) {
      accountToken.set(null);
      clearAccountFields();
    }
  }
}

void restoreAccountSession().catch(() => undefined);

/** SHA-256 hex of the avatar data-URL string — the canonical avatar
 * identity shared with the server profile and chunk verification. */
export async function avatarHashOf(dataUrl: string): Promise<string> {
  const bytes = new TextEncoder().encode(dataUrl);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface CachedAvatar {
  hash: string;
  dataUrl: string;
}

function loadAvatarCache(): Record<string, CachedAvatar> {
  try {
    const raw = JSON.parse(localStorage.getItem(AVATAR_CACHE_KEY) ?? '{}') as Record<
      string,
      CachedAvatar
    >;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

/** Avatars of other users, keyed by global user_id. The owner's own
 * avatar stays in settings.avatar; this cache is for everyone else. */
export const accountAvatars = writable<Record<string, CachedAvatar>>(loadAvatarCache());

function persistAvatarCache(map: Record<string, CachedAvatar>): void {
  try {
    localStorage.setItem(AVATAR_CACHE_KEY, JSON.stringify(map));
  } catch {
    // Quota/full storage: cache is best-effort, avatars re-fetch later.
  }
}

export function cachedAvatar(userId: string, hash?: string | null): string | null {
  const entry = accountAvatars.get()[userId];
  if (!entry) return null;
  if (hash && entry.hash !== hash.toLowerCase()) return null;
  return entry.dataUrl;
}

/** Verify (size, mime prefix, SHA-256 identity) and cache an avatar. */
export async function cacheAvatar(userId: string, dataUrl: string): Promise<boolean> {
  if (
    dataUrl.length > 60_000 ||
    !(dataUrl.startsWith('data:image/webp') || dataUrl.startsWith('data:image/jpeg'))
  ) {
    return false;
  }
  const hash = await avatarHashOf(dataUrl);
  const map = { ...accountAvatars.get(), [userId]: { hash, dataUrl } };
  accountAvatars.set(map);
  persistAvatarCache(map);
  return true;
}

interface PendingAvatar {
  chunks: number;
  parts: (string | null)[];
  /** Reassembly older than this is dropped (abandoned/corrupt fetches
   * must not accumulate in memory forever). */
  startedAt: number;
}

/** Bounds for the reassembly buffer above: stale partial downloads
 * expire, and the number of concurrent assemblies is capped, so a
 * peer streaming junk chunks cannot grow client memory without limit. */
const PENDING_AVATAR_TTL_MS = 60_000;
const PENDING_AVATAR_MAX = 32;

function prunePendingAvatars(now: number): void {
  for (const [key, pending] of pendingAvatars) {
    if (now - pending.startedAt > PENDING_AVATAR_TTL_MS) pendingAvatars.delete(key);
  }
  while (pendingAvatars.size > PENDING_AVATAR_MAX) {
    const oldest = pendingAvatars.keys().next().value as string;
    pendingAvatars.delete(oldest);
  }
}

const pendingAvatars = new Map<string, PendingAvatar>();

/**
 * Feed one relayed chunk (`avatar_chunk` from signaling.ts) into the
 * reassembly buffer. When the last missing piece arrives, the joined
 * data-URL is hash-checked against the advertised `avatarHash`, cached
 * under the owner's user_id, and returned; otherwise null.
 */
export async function acceptAvatarChunk(chunk: {
  fromUserId: string;
  avatarHash: string;
  seq: number;
  chunks: number;
  data: string;
}): Promise<string | null> {
  const hash = chunk.avatarHash.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) return null;
  if (chunk.seq < 0 || chunk.seq >= chunk.chunks || chunk.chunks < 1 || chunk.chunks > 16) {
    return null;
  }
  prunePendingAvatars(Date.now());
  const key = `${chunk.fromUserId}:${hash}`;
  let pending = pendingAvatars.get(key);
  if (!pending || pending.chunks !== chunk.chunks) {
    pending = {
      chunks: chunk.chunks,
      parts: Array<string | null>(chunk.chunks).fill(null),
      startedAt: Date.now()
    };
    pendingAvatars.set(key, pending);
  }
  pending.parts[chunk.seq] = chunk.data;
  if (pending.parts.some((p) => p === null)) return null;
  pendingAvatars.delete(key);
  const dataUrl = pending.parts.join('');
  if ((await avatarHashOf(dataUrl)) !== hash) return null;
  return (await cacheAvatar(chunk.fromUserId, dataUrl)) ? dataUrl : null;
}

// Loading *other* users' avatars over the signaling relay
// (`avatar_fetch` -> owner chunks -> acceptAvatarChunk above) lives in
// signaling.ts as `fetchRemoteAvatar`, because it needs the signaling
// sockets; this module only owns the cache and reassembly.
