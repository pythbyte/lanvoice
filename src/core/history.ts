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
