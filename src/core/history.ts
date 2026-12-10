import type { ChatItem } from './state';
import { safeAvatar } from './safe';

const DB_NAME = 'lanvoice-history';
const STORE = 'kv';
const INDEX_ID = 'index';
const HISTORY_PREFIX = 'history:';
const AUTHORS_PREFIX = 'authors:';

const LEGACY_HISTORY_PREFIX = 'lanvoice.history.v1:';
const LEGACY_INDEX_KEY = 'lanvoice.history.index.v1';
const LEGACY_AUTHORS_PREFIX = 'lanvoice.authors.v1:';

const MAX_ITEMS = 1000;
const MAX_SERVERS = 20;
const MAX_AUTHORS = 500;

interface IndexEntry {
  key: string;
  serverName: string;
  updatedAt: number;
}

export interface StoredAuthor {
  name: string;
  avatar: string | null;
  updatedAt: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    dbPromise.catch(() => {
      dbPromise = null;
    });
  }
  return dbPromise;
}

async function idbGet<T>(key: string): Promise<T | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
    request.onsuccess = () => resolve(request.result as T | undefined);
    request.onerror = () => reject(request.error);
  });
}

async function idbSet(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function idbDelete(key: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function legacyTake(storageKey: string): string | null {
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw !== null) localStorage.removeItem(storageKey);
    return raw;
  } catch {
    return null;
  }
}

export function historyKeyFor(s: {
  addr: string;
  shareAddr: string;
  hosting: boolean;
  serverName?: string;
}): string {
  if (s.addr === 'p2p') return `p2p:${s.serverName || 'LanVoice'}`;
  return s.hosting ? s.shareAddr || s.addr : s.addr;
}

function validItems(parsed: unknown): ChatItem[] | null {
  if (!Array.isArray(parsed)) return null;
  return parsed.filter(
    (i) =>
      i &&
      typeof i.id === 'string' &&
      typeof i.ts === 'number' &&
      (typeof i.text === 'string' || i.image?.path)
  ) as ChatItem[];
}

async function loadIndex(): Promise<IndexEntry[]> {
  try {
    const stored = await idbGet<IndexEntry[]>(INDEX_ID);
    const legacy = legacyTake(LEGACY_INDEX_KEY);
    const merged = new Map<string, IndexEntry>();
    for (const e of Array.isArray(stored) ? stored : []) merged.set(e.key, e);
    if (legacy) {
      try {
        const parsed = JSON.parse(legacy);
        for (const e of Array.isArray(parsed) ? parsed : []) {
          if (e && typeof e.key === 'string' && !merged.has(e.key)) merged.set(e.key, e);
        }
      } catch {
        // ignore a corrupt legacy index
      }
    }
    return [...merged.values()].filter((e) => e && typeof e.key === 'string');
  } catch {
    return [];
  }
}

export async function loadHistory(key: string): Promise<ChatItem[] | null> {
  try {
    const stored = await idbGet<unknown>(HISTORY_PREFIX + key);
    if (stored !== undefined) return validItems(stored);
    const legacy = legacyTake(LEGACY_HISTORY_PREFIX + encodeURIComponent(key));
    if (!legacy) return null;
    const items = validItems(JSON.parse(legacy));
    if (items) {
      await idbSet(HISTORY_PREFIX + key, items.slice(-MAX_ITEMS));
      const index = await loadIndex();
      if (!index.some((e) => e.key === key)) {
        index.push({ key, serverName: '', updatedAt: Date.now() });
        await idbSet(INDEX_ID, index);
      }
    }
    return items;
  } catch {
    return null;
  }
}

export async function saveHistory(
  key: string,
  serverName: string,
  items: ChatItem[]
): Promise<void> {
  try {
    await idbSet(HISTORY_PREFIX + key, items.slice(-MAX_ITEMS));
    const index = (await loadIndex()).filter((e) => e.key !== key);
    index.push({ key, serverName, updatedAt: Date.now() });
    index.sort((a, b) => b.updatedAt - a.updatedAt);
    while (index.length > MAX_SERVERS) {
      const evicted = index.pop()!;
      await idbDelete(HISTORY_PREFIX + evicted.key);
      await idbDelete(AUTHORS_PREFIX + evicted.key);
    }
    await idbSet(INDEX_ID, index);
  } catch {
    // Storage unavailable: history is best-effort, never break chat.
  }
}

function sanitizeAuthors(parsed: unknown): Record<string, StoredAuthor> {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, StoredAuthor> = {};
  for (const [clientId, value] of Object.entries(parsed)) {
    if (!clientId || clientId.length > 64) continue;
    const v = value as Partial<StoredAuthor>;
    if (typeof v?.name !== 'string') continue;
    out[clientId] = {
      name: v.name,
      avatar: safeAvatar(v.avatar),
      updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : 0
    };
  }
  return out;
}

export async function loadAuthors(key: string): Promise<Record<string, StoredAuthor>> {
  try {
    const stored = await idbGet<unknown>(AUTHORS_PREFIX + key);
    if (stored !== undefined) return sanitizeAuthors(stored);
    const legacy = legacyTake(LEGACY_AUTHORS_PREFIX + encodeURIComponent(key));
    if (!legacy) return {};
    const authors = sanitizeAuthors(JSON.parse(legacy));
    await idbSet(AUTHORS_PREFIX + key, authors);
    return authors;
  } catch {
    return {};
  }
}

export async function saveAuthors(
  key: string,
  authors: Record<string, StoredAuthor>
): Promise<void> {
  try {
    const entries = Object.entries(authors)
      .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      .slice(0, MAX_AUTHORS);
    await idbSet(AUTHORS_PREFIX + key, Object.fromEntries(entries));
  } catch {
    // Storage unavailable: the cache is best-effort.
  }
}

export async function clearAllHistory(): Promise<void> {
  try {
    const db = await openDb();
    db.close();
  } catch {
    // nothing open
  }
  dbPromise = null;
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(DB_NAME);
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
}
