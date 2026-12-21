import { localeTag, tr } from './i18n';
// gif: animated avatars are a deliberate SS_ERA feature (the server
// accepts GIF prefixes too); it stays a raster <img> source like the rest.
const AVATAR_PATTERN = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
export const MAX_AVATAR_CHARS = 60_000;

export function safeAvatar(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_AVATAR_CHARS) return null;
  return AVATAR_PATTERN.test(value) ? value : null;
}

export const MAX_FONT_FAMILY_CHARS = 80;

/** Validate a stored UI font family (experimental font picker): a plain
 * family name like "Segoe UI" or "Times New Roman". Returns '' for
 * anything else — '' means "theme default font". The structural
 * characters are rejected so a tampered localStorage value can never
 * break out of the CSS `font-family` value it is applied through. */
export function safeFontFamily(value: unknown): string {
  if (typeof value !== 'string') return '';
  const v = value.trim();
  if (v.length === 0 || v.length > MAX_FONT_FAMILY_CHARS) return '';
  if (/[\u0000-\u001f\u007f;{}<>"\\]/.test(v)) return '';
  return v;
}

/** Sticker images ride one WebSocket frame (`MAX_WS_MESSAGE` in
 * crates/server, 8 MiB on both ends), so the cap is sized for animated
 * GIFs (~4.5 MiB binary) with headroom for the JSON envelope. Mirrors
 * `MAX_STICKER_IMAGE` in crates/server. */
export const MAX_STICKER_CHARS = 6_000_000;

export function safeStickerImage(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_STICKER_CHARS) return null;
  return AVATAR_PATTERN.test(value) ? value : null;
}

export interface SafeSticker {
  id: string;
  name: string;
  image: string;
}

/** Validate a sticker arriving from the network (or restored from stored
 * history): usable id, sane name, and a raster data-URL image within the
 * frame budget. Returns null for anything else — callers drop the sticker
 * but keep the surrounding message. */
export function safeSticker(value: unknown): SafeSticker | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<SafeSticker>;
  if (typeof v.id !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(v.id)) return null;
  const image = safeStickerImage(v.image);
  if (!image) return null;
  const name =
    typeof v.name === 'string' ? v.name.trim().slice(0, 48) : '';
  return { id: v.id, name: name || tr('Стикер'), image };
}

const PRIVATE_V4: Array<(a: number, b: number) => boolean> = [
  (a) => a === 10,
  (a, b) => a === 172 && b >= 16 && b <= 31,
  (a, b) => a === 192 && b === 168,
  (a, b) => a === 169 && b === 254,
  (a, b) => a === 100 && b >= 64 && b <= 127
];

export function isPrivateLanHost(rawHost: string): boolean {
  const host = rawHost.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
  if (host.includes(':')) {
    return /^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host);
  }
  const parts = host.split('.');
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) {
    return false;
  }
  const [a, b] = parts.map(Number);
  return PRIVATE_V4.some((test) => test(a, b));
}

export function isPlausibleFileUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) return false;
    const port = Number(u.port);
    if (!u.port || port < 1024 || port > 65535) return false;
    if (!isPrivateLanHost(u.hostname)) return false;
    return /^\/f\/[0-9a-f]{32}$/.test(u.pathname);
  } catch {
    return false;
  }
}

export function extractRoomCodeInput(raw: string): string {
  const text = raw.trim();
  const match = text.match(/(?:lanvoice:\/\/join\/|\/join\/)([A-Za-z0-9-]{8,9})\b/i);
  return match ? match[1] : text;
}

/** Normalize a host-reported ISO 3166-1 alpha-2 country code for the
 * public listing. 'XX' (used by lookup services for "unknown") and
 * anything that is not exactly two ASCII letters yields '' (no flag). */
export function normalizeCountryCode(value: unknown): string {
  if (typeof value !== 'string') return '';
  const code = value.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) && code !== 'XX' ? code : '';
}

/** Flag emoji for a country code ('RU' -> 🇷🇺), or '' when the code is
 * not usable — callers render nothing then. */
export function countryFlagEmoji(code: string): string {
  const normalized = normalizeCountryCode(code);
  if (!normalized) return '';
  return String.fromCodePoint(
    ...[...normalized].map((ch) => 127397 + ch.charCodeAt(0))
  );
}

/** Flag image URL for a country code, or '' when the code is not
 * usable. Images rather than the regional-indicator emoji: Windows
 * emoji fonts (Segoe UI Emoji, hence WebView2) have no flag glyphs
 * and render 'KZ' as letters, so only an <img> shows a flag there. */
export function countryFlagUrl(code: string): string {
  const normalized = normalizeCountryCode(code);
  return normalized ? `https://flagcdn.com/w40/${normalized.toLowerCase()}.png` : '';
}

/** Localized country name for tooltips ('RU' -> 'Россия'); falls back
 * to the code itself when Intl cannot localize it. */
export function countryDisplayName(code: string): string {
  const normalized = normalizeCountryCode(code);
  if (!normalized) return '';
  try {
    return new Intl.DisplayNames([localeTag()], { type: 'region' }).of(normalized) ?? normalized;
  } catch {
    return normalized;
  }
}

export async function passwordProof(password: string, nonce: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(nonce));
  return Array.from(new Uint8Array(signature), (b) => b.toString(16).padStart(2, '0')).join('');
}
