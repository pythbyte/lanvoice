import { ipc } from './ipc';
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
const BLOB_PREFIX = 'sticker:';
const BLOB_INDEX_ID = 'sticker-index';
// Each committed room also carries its image references. Missing entries
// are rooms that still need migration, even after an interrupted launch.
const IMAGE_INDEX_ID = 'history-images-v1';
type ImageIndex = Record<string, string[]>;
const REF_PREFIX = 'ref:';
export const MISSING_STICKER_TEXT = '[стикер не сохранён в истории]';
export const MAX_STICKER_STORE_CHARS = 64 * 1024 * 1024;

export type BlobIndex = Record<string, { size: number; uses: Record<string, number> }>;

export function planStickerStore(
  index: BlobIndex,
  key: string,
  refs: Map<string, { size: number; ts: number }>,
  droppedKeys: string[],
  budget: number
): { next: BlobIndex; removed: string[] } {
  const all: BlobIndex = {};
  for (const [hash, entry] of Object.entries(index)) {
    const uses = { ...entry.uses };
    delete uses[key];
    for (const k of droppedKeys) delete uses[k];
    all[hash] = { size: entry.size, uses };
  }
  for (const [hash, ref] of refs) {
    all[hash] ??= { size: ref.size, uses: {} };
    all[hash].uses[key] = ref.ts;
  }
  const newest = (hash: string) => Math.max(...Object.values(all[hash].uses));
  const used = Object.keys(all)
    .filter((h) => Object.keys(all[h].uses).length > 0)
    .sort((a, b) => newest(b) - newest(a));
  const next: BlobIndex = {};
  let total = 0;
  for (const hash of used) {
    if (total + all[hash].size > budget) continue;
    total += all[hash].size;
    next[hash] = all[hash];
  }
  return { next, removed: Object.keys(index).filter((h) => !next[h]) };
}

const stickerHashes = new WeakMap<object, string>();

async function stickerHash(sticker: { image: string }): Promise<string> {
  let hash = stickerHashes.get(sticker);
  if (!hash) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sticker.image));
    hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    stickerHashes.set(sticker, hash);
  }
  return hash;
}

function withoutSticker(item: ChatItem): ChatItem {
  const { sticker: _sticker, ...rest } = item;
  return { ...rest, text: item.text || MISSING_STICKER_TEXT };
}

async function hydrateStickers(items: ChatItem[] | null): Promise<ChatItem[] | null> {
  if (!items) return null;
  const blobs = new Map<string, Promise<string | undefined>>();
  return Promise.all(
    items.map(async (item) => {
      const image = item.sticker?.image;
      if (!item.sticker || !image?.startsWith(REF_PREFIX)) return item;
      const hash = image.slice(REF_PREFIX.length);
      let blob = blobs.get(hash);
      if (!blob) {
        blob = idbGet<string>(BLOB_PREFIX + hash).catch(() => undefined);
        blobs.set(hash, blob);
      }
      const data = await blob;
      if (!data) return withoutSticker(item);
      const sticker = { ...item.sticker, image: data };
      stickerHashes.set(sticker, hash);
      return { ...item, sticker };
    })
  );
}

let writeChain: Promise<void> = Promise.resolve();

function serialWrite(task: () => Promise<void>): Promise<void> {
  writeChain = writeChain.then(task).catch((error) => {
    console.warn('History update failed', error);
  });
  return writeChain;
}

async function writeHistory(
  key: string,
  items: ChatItem[],
  droppedKeys: string[],
  serverIndex?: IndexEntry[]
): Promise<void> {
  const tail = items.slice(-MAX_ITEMS);
  const hashes = await Promise.all(
    tail.map(async (i) =>
      i.sticker?.image.startsWith('data:') ? stickerHash(i.sticker) : null
    )
  );
  const refs = new Map<string, { size: number; ts: number }>();
  const images = new Map<string, string>();
  tail.forEach((item, n) => {
    const hash = hashes[n];
    if (!hash || !item.sticker) return;
    images.set(hash, item.sticker.image);
    refs.set(hash, {
      size: item.sticker.image.length,
      ts: Math.max(item.ts, refs.get(hash)?.ts ?? 0)
    });
  });
  const index = (await idbGet<BlobIndex>(BLOB_INDEX_ID)) ?? {};
  const { next, removed } = planStickerStore(
    index,
    key,
    refs,
    droppedKeys,
    MAX_STICKER_STORE_CHARS
  );
  const saved = tail.map((item, n) => {
    const hash = hashes[n];
    if (!hash || !item.sticker) return item;
    if (!next[hash]) return withoutSticker(item);
    return { ...item, sticker: { ...item.sticker, image: REF_PREFIX + hash } };
  });
  const pins = (await idbGet<ImageIndex>(IMAGE_INDEX_ID)) ?? {};
  for (const k of droppedKeys) delete pins[k];
  pins[key] = [...new Set(tail.flatMap((item) =>
    item.image?.path && /[\\/]chat-images[\\/]/i.test(item.image.path) ? [item.image.path] : []
  ))];

  // No async work between requests. A quota error or a synchronous
  // structured-clone failure must roll back deletes as well as puts.
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    const store = tx.objectStore(STORE);
    try {
      for (const hash of removed) store.delete(BLOB_PREFIX + hash);
      for (const [hash, image] of images) {
        if (next[hash] && !index[hash]) store.put(image, BLOB_PREFIX + hash);
      }
      for (const k of droppedKeys) {
        store.delete(HISTORY_PREFIX + k);
        store.delete(AUTHORS_PREFIX + k);
      }
      store.put(next, BLOB_INDEX_ID);
      store.put(pins, IMAGE_INDEX_ID);
      store.put(saved, HISTORY_PREFIX + key);
      if (serverIndex) store.put(serverIndex, INDEX_ID);
    } catch (e) {
      tx.abort();
      reject(e);
    }
  });
}

export function compactStoredHistories(): Promise<void> {
  return serialWrite(async () => {
    const db = await openDb();
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const req = db.transaction(STORE).objectStore(STORE).getAllKeys();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const done = (await idbGet<ImageIndex>(IMAGE_INDEX_ID)) ?? {};
    for (const id of keys) {
      if (typeof id !== 'string' || !id.startsWith(HISTORY_PREFIX)) continue;
      const key = id.slice(HISTORY_PREFIX.length);
      if (Object.hasOwn(done, key)) continue;
      const items = validItems(await idbGet<unknown>(id));
      if (!items) return;
      await writeHistory(key, items, []);
    }
    // Only after every room has been indexed can orphaned files be pruned.
    const pins = (await idbGet<ImageIndex>(IMAGE_INDEX_ID)) ?? {};
    await ipc.pruneImageCache(Object.values(pins).flat());
  });
}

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
  historyKey?: string;
}): string {
  if (s.historyKey) return s.historyKey;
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
    if (stored !== undefined) return await hydrateStickers(validItems(stored));
    const oldKey = LEGACY_HISTORY_PREFIX + encodeURIComponent(key);
    const legacy = localStorage.getItem(oldKey);
    if (!legacy) return null;
    const items = validItems(JSON.parse(legacy));
    if (items) {
      await serialWrite(async () => {
        const index = await loadIndex();
        if (!index.some((e) => e.key === key)) index.push({ key, serverName: '', updatedAt: Date.now() });
        await writeHistory(key, items, [], index);
        localStorage.removeItem(oldKey);
      });
    }
    return items;
  } catch {
    return null;
  }
}

export function saveHistory(
  key: string,
  serverName: string,
  items: ChatItem[]
): Promise<void> {
  return serialWrite(async () => {
    const index = (await loadIndex()).filter((e) => e.key !== key);
    index.push({ key, serverName, updatedAt: Date.now() });
    index.sort((a, b) => b.updatedAt - a.updatedAt);
    const evicted = index.splice(MAX_SERVERS).map((e) => e.key);
    await writeHistory(key, items, evicted, index);
  });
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
  await writeChain;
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
