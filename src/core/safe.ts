// gif: animated avatars are a deliberate SS_ERA feature (the server
// accepts GIF prefixes too); it stays a raster <img> source like the rest.
const AVATAR_PATTERN = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
export const MAX_AVATAR_CHARS = 60_000;

export function safeAvatar(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > MAX_AVATAR_CHARS) return null;
  return AVATAR_PATTERN.test(value) ? value : null;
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
