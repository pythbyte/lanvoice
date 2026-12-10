import type { ChatItem } from './state';

// Per-server persistent chat history in localStorage: text messages and
// image messages only (plain file transfers are session-scoped and not
// stored). Keyed by the server address the client connects to, so the
// same room's history (and search over it) survives restarts.

const PREFIX = 'lanvoice.history.v1:';
const INDEX_KEY = 'lanvoice.history.index.v1';
const MAX_ITEMS = 1000;
const MAX_SERVERS = 20;
const MAX_BYTES = 3_500_000;

interface IndexEntry {
  key: string;
  serverName: string;
  updatedAt: number;
}

export function historyKeyFor(s: {
  addr: string;
  shareAddr: string;
  hosting: boolean;
  serverName?: string;
}): string {
  // P2P sessions have no address; key them by the room name instead.
  if (s.addr === 'p2p') return `p2p:${s.serverName || 'LanVoice'}`;
  return s.hosting ? s.shareAddr || s.addr : s.addr;
}

function loadIndex(): IndexEntry[] {
  try {
    const raw = JSON.parse(localStorage.getItem(INDEX_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((e) => e && typeof e.key === 'string') : [];
  } catch {
    return [];
  }
}

function storeKey(key: string): string {
  return PREFIX + encodeURIComponent(key);
}

export function loadHistory(key: string): ChatItem[] | null {
  try {
    const raw = localStorage.getItem(storeKey(key));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter(
      (i) =>
        i &&
        typeof i.id === 'string' &&
        typeof i.ts === 'number' &&
        (typeof i.text === 'string' || i.image?.path)
    ) as ChatItem[];
  } catch {
    return null;
  }
}

/** Last-seen profile per stable client id for one server. Persisted
 * separately from the messages so history from previous visits can show
 * author avatars even when the author is offline now — the per-connection
 * session id in old messages changes on every rejoin, the client id
 * does not. */
export interface StoredAuthor {
  name: string;
  avatar: string | null;
  updatedAt: number;
}

const AUTHORS_PREFIX = 'lanvoice.authors.v1:';
const MAX_AUTHORS_BYTES = 1_500_000;

function authorsStoreKey(key: string): string {
  return AUTHORS_PREFIX + encodeURIComponent(key);
}

export function loadAuthors(key: string): Record<string, StoredAuthor> {
  try {
    const raw = localStorage.getItem(authorsStoreKey(key));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, StoredAuthor> = {};
    for (const [clientId, value] of Object.entries(parsed)) {
      if (!clientId || clientId.length > 64) continue;
      const v = value as Partial<StoredAuthor>;
      if (typeof v?.name !== 'string') continue;
      const avatar =
        typeof v.avatar === 'string' && v.avatar.length <= 262_144 ? v.avatar : null;
      out[clientId] = {
        name: v.name,
        avatar,
        updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : 0
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function saveAuthors(key: string, authors: Record<string, StoredAuthor>): void {
  try {
    const entries = Object.entries(authors).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    let json = JSON.stringify(Object.fromEntries(entries));
    while (json.length > MAX_AUTHORS_BYTES && entries.length > 1) {
      entries.pop();
      json = JSON.stringify(Object.fromEntries(entries));
    }
    if (json.length <= MAX_AUTHORS_BYTES) {
      localStorage.setItem(authorsStoreKey(key), json);
    }
  } catch {
    // Storage full/blocked: the cache is best-effort.
  }
}

/**
 * Fold a pre-account local clientId into the global account user_id
 * after registration/login: the legacy guest identity is the same
 * person, so their persisted authorship should survive the switch.
 * Returns true if an entry was moved (newer entry wins on collision).
 */
export function remapLegacyAuthor(
  authors: Record<string, StoredAuthor>,
  legacyId: string,
  stableId: string
): boolean {
  const legacy = authors[legacyId];
  if (!legacy) return false;
  const current = authors[stableId];
  if (!current || legacy.updatedAt > current.updatedAt) authors[stableId] = legacy;
  delete authors[legacyId];
  return true;
}

/** Same identity fold for persisted chat items (`clientId`/`toClientId`). */
export function remapLegacyChatItems(
  items: ChatItem[],
  legacyId: string,
  stableId: string
): { items: ChatItem[]; changed: boolean } {
  let changed = false;
  const mapped = items.map((item) => {
    let next = item;
    if (item.clientId === legacyId) next = { ...next, clientId: stableId };
    if (next.toClientId === legacyId) next = { ...next, toClientId: stableId };
    if (next !== item) changed = true;
    return next;
  });
  return { items: changed ? mapped : items, changed };
}

export function saveHistory(key: string, serverName: string, items: ChatItem[]): void {
  try {
    let trimmed = items.slice(-MAX_ITEMS);
    let json = JSON.stringify(trimmed);
    while (json.length > MAX_BYTES && trimmed.length > 50) {
      trimmed = trimmed.slice(25);
      json = JSON.stringify(trimmed);
    }
    if (json.length > MAX_BYTES) return;
    localStorage.setItem(storeKey(key), json);
    const index = loadIndex().filter((e) => e.key !== key);
    index.push({ key, serverName, updatedAt: Date.now() });
    index.sort((a, b) => b.updatedAt - a.updatedAt);
    while (index.length > MAX_SERVERS) {
      const evicted = index.pop()!;
      localStorage.removeItem(storeKey(evicted.key));
    }
    localStorage.setItem(INDEX_KEY, JSON.stringify(index));
  } catch {
    // Storage full/blocked: history is best-effort, never break chat.
  }
}
