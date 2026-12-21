import { writable } from './store';
import { MAX_STICKER_CHARS, safeSticker, safeStickerImage } from './safe';
import type { StickerInfo } from './bindings';
import { tr } from './i18n';

/** One of the user's own sticker packs, kept locally (IndexedDB) whether
 * or not it is published to the room. Publishing mirrors it to the server
 * pack store so every participant sees it in their picker. */
export interface LocalStickerPack {
  id: string;
  name: string;
  stickers: StickerInfo[];
  /** Signature (see `packSignature`) of the content last published to the
   * server; stale as soon as the pack is edited. */
  publishedSignature?: string;
}

/** Mirrors the server cap (`MAX_STICKERS_PER_PACK` in crates/server). */
export const MAX_LOCAL_STICKERS = 24;

export const localStickerPacks = writable<LocalStickerPack[]>([]);

let idCounter = 0;
export function newId(): string {
  idCounter += 1;
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${idCounter}-${Math.floor(Math.random() * 1e9).toString(36)}`;
}

/** Cheap content hash of a pack (name + sticker ids/names/images). Used to
 * tell "published and unchanged" apart from "edited since publishing" —
 * a full hash of a few MB of data URLs is still only a few ms. */
export function packSignature(
  pack: Pick<LocalStickerPack, 'name' | 'stickers'>
): string {
  let h = 2166136261;
  const mix = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  };
  mix(pack.name);
  for (const st of pack.stickers) {
    mix(st.id);
    mix(st.name);
    mix(st.image);
  }
  return (h >>> 0).toString(36);
}

export function isPackPublished(pack: LocalStickerPack): boolean {
  return (
    pack.publishedSignature !== undefined &&
    pack.publishedSignature === packSignature(pack)
  );
}

// --- Persistence (IndexedDB, same kv pattern as history.ts) -------------

const DB_NAME = 'lanvoice-stickers';
const STORE = 'kv';
const PACKS_KEY = 'packs:v1';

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

function sanitizePacks(parsed: unknown): LocalStickerPack[] {
  if (!Array.isArray(parsed)) return [];
  const out: LocalStickerPack[] = [];
  for (const raw of parsed) {
    if (!raw || typeof raw !== 'object') continue;
    const p = raw as Partial<LocalStickerPack>;
    if (typeof p.id !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(p.id)) continue;
    const stickers = (Array.isArray(p.stickers) ? p.stickers : [])
      .map((s) => safeSticker(s))
      .filter((s): s is StickerInfo => s !== null)
      .slice(0, MAX_LOCAL_STICKERS);
    const pack: LocalStickerPack = {
      id: p.id,
      name: typeof p.name === 'string' ? p.name.trim().slice(0, 48) || tr('Пак') : tr('Пак'),
      stickers
    };
    if (
      typeof p.publishedSignature === 'string' &&
      p.publishedSignature === packSignature(pack)
    ) {
      pack.publishedSignature = p.publishedSignature;
    }
    out.push(pack);
  }
  return out.slice(0, 32);
}

let loadPromise: Promise<void> | null = null;
let loaded = false;

/** Load the local packs once (idempotent; the picker/editor call this). */
export function loadLocalStickerPacks(): Promise<void> {
  if (!loadPromise) {
    loadPromise = (async () => {
      try {
        localStickerPacks.set(sanitizePacks(await idbGet(PACKS_KEY)));
      } catch {
        // Storage unavailable: packs stay in-memory for this run.
      }
      loaded = true;
    })();
  }
  return loadPromise;
}

let saveTimer: number | undefined;

/** Persist the current local packs (debounced). Best-effort like history. */
export function saveLocalStickerPacks(): void {
  if (saveTimer !== undefined) window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    void idbSet(PACKS_KEY, localStickerPacks.get()).catch(() => undefined);
  }, 250);
}

function updatePack(
  id: string,
  fn: (pack: LocalStickerPack) => LocalStickerPack
): LocalStickerPack | null {
  let next: LocalStickerPack | null = null;
  localStickerPacks.update((packs) =>
    packs.map((p) => {
      if (p.id !== id) return p;
      next = fn(p);
      return next;
    })
  );
  if (next) saveLocalStickerPacks();
  return next;
}

export function createLocalPack(name: string): LocalStickerPack {
  const pack: LocalStickerPack = {
    id: newId(),
    name: name.trim().slice(0, 48) || tr('Новый пак'),
    stickers: []
  };
  localStickerPacks.update((packs) => [...packs, pack]);
  saveLocalStickerPacks();
  return pack;
}

export function renameLocalPack(id: string, name: string): void {
  // Stored raw while typing (trimming on every keystroke would eat the
  // space after a word); callers normalize on blur. Length-capped here.
  updatePack(id, (p) => ({ ...p, name: name.slice(0, 48) }));
}

export function deleteLocalPack(id: string): void {
  localStickerPacks.update((packs) => packs.filter((p) => p.id !== id));
  saveLocalStickerPacks();
}

export function addStickersToPack(packId: string, stickers: StickerInfo[]): void {
  if (!stickers.length) return;
  updatePack(packId, (p) => ({
    ...p,
    stickers: [...p.stickers, ...stickers].slice(0, MAX_LOCAL_STICKERS)
  }));
}

export function removeStickerFromPack(packId: string, stickerId: string): void {
  updatePack(packId, (p) => ({
    ...p,
    stickers: p.stickers.filter((s) => s.id !== stickerId)
  }));
}

export function renameStickerInPack(
  packId: string,
  stickerId: string,
  name: string
): void {
  updatePack(packId, (p) => ({
    ...p,
    stickers: p.stickers.map((s) =>
      s.id === stickerId ? { ...s, name: name.slice(0, 48) } : s
    )
  }));
}

export function replaceStickerInPack(packId: string, sticker: StickerInfo): void {
  updatePack(packId, (p) => ({
    ...p,
    stickers: p.stickers.map((s) => (s.id === sticker.id ? sticker : s))
  }));
}

export function moveStickerInPack(
  packId: string,
  stickerId: string,
  dir: -1 | 1
): void {
  updatePack(packId, (p) => {
    const i = p.stickers.findIndex((s) => s.id === stickerId);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= p.stickers.length) return p;
    const stickers = [...p.stickers];
    [stickers[i], stickers[j]] = [stickers[j], stickers[i]];
    return { ...p, stickers };
  });
}

export function markPackPublished(packId: string, signature: string): void {
  updatePack(packId, (p) => ({ ...p, publishedSignature: signature }));
}

export function markPackUnpublished(packId: string): void {
  updatePack(packId, (p) => ({ ...p, publishedSignature: undefined }));
}

// --- Image processing -----------------------------------------------------

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(tr('Не удалось открыть изображение')));
    img.src = src;
  });
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function drawFit(
  img: HTMLImageElement,
  maxDim: number,
  square: boolean
): HTMLCanvasElement {
  const iw = img.naturalWidth || img.width;
  const ih = img.naturalHeight || img.height;
  const canvas = document.createElement('canvas');
  if (square) {
    const side = Math.min(iw, ih);
    const scale = Math.min(1, maxDim / side);
    const out = Math.max(1, Math.round(side * scale));
    canvas.width = out;
    canvas.height = out;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(
      img,
      (iw - side) / 2,
      (ih - side) / 2,
      side,
      side,
      0,
      0,
      out,
      out
    );
  } else {
    const scale = Math.min(1, maxDim / Math.max(iw, ih));
    canvas.width = Math.max(1, Math.round(iw * scale));
    canvas.height = Math.max(1, Math.round(ih * scale));
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  }
  return canvas;
}

function canvasToDataUrl(canvas: HTMLCanvasElement): Promise<string> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        resolve(canvas.toDataURL('image/webp'));
        return;
      }
      void blobToDataUrl(blob).then(resolve, () => resolve(''));
    }, 'image/webp', 0.82);
  });
}

/** Re-encode `img` at decreasing sizes until the data URL fits the
 * per-frame budget (webp first — small and alpha-capable in WebView2 —
 * with the canvas quality knob). Returns null when even the smallest
 * rendition is too large. */
async function rasterize(
  img: HTMLImageElement,
  square: boolean
): Promise<string | null> {
  // The ladder reaches down to 128px/q0.35 on purpose: chat renders
  // stickers at ≤176px, so a soft small rendition beats the image being
  // skipped entirely (busy first frames of big GIFs otherwise stay over
  // the frame budget even at 192px).
  for (const maxDim of [512, 384, 256, 192, 160, 128]) {
    const canvas = drawFit(img, maxDim, square);
    for (const quality of [0.82, 0.65, 0.5, 0.35]) {
      const url = await new Promise<string>((resolve) => {
        canvas.toBlob(
          (blob) => {
            if (!blob) {
              resolve('');
              return;
            }
            void blobToDataUrl(blob).then(resolve, () => resolve(''));
          },
          'image/webp',
          quality
        );
      });
      if (url && url.length <= MAX_STICKER_CHARS && safeStickerImage(url)) return url;
    }
    const png = canvas.toDataURL('image/png');
    if (png.length <= MAX_STICKER_CHARS && safeStickerImage(png)) return png;
  }
  return null;
}

function nameFromFile(name: string | undefined): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? '';
  const stem = base.replace(/\.[^.]+$/, '').trim();
  return stem.slice(0, 48) || tr('Стикер');
}

export interface StickerProcessOptions {
  /** Center-crop to a square before scaling (classic sticker shape). */
  square?: boolean;
}

/** Turn an image file/blob into a sticker that fits one WebSocket frame.
 * Small animated GIFs are kept as-is (canvas would flatten them); bigger
 * GIFs fall back to their first frame. Null when nothing fits. */
export async function fileToSticker(
  file: File | Blob,
  opts: StickerProcessOptions = {}
): Promise<StickerInfo | null> {
  const name = nameFromFile((file as File).name);
  if (file.type === 'image/gif') {
    const url = await blobToDataUrl(file);
    if (safeStickerImage(url)) return { id: newId(), name, image: url };
  }
  const src = URL.createObjectURL(file);
  try {
    const img = await loadImage(src);
    const image = await rasterize(img, !!opts.square);
    return image ? { id: newId(), name, image } : null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(src);
  }
}

export interface CaptionOptions {
  text: string;
  position: 'top' | 'bottom';
  color: string;
}

/** Burn a caption into a sticker (top/bottom, wrapped, outlined). The
 * result is a static rendition — an animated source loses animation. */
export async function addCaptionToSticker(
  sticker: StickerInfo,
  opts: CaptionOptions
): Promise<StickerInfo | null> {
  const text = opts.text.trim().slice(0, 120);
  if (!text) return sticker;
  try {
    const img = await loadImage(sticker.image);
    const canvas = drawFit(img, 512, false);
    const ctx = canvas.getContext('2d')!;
    const w = canvas.width;
    const h = canvas.height;
    let fontPx = Math.max(14, Math.round(w * 0.085));
    const setFont = () => {
      ctx.font = `800 ${fontPx}px Arial, sans-serif`;
    };
    setFont();
    // Wrap words to the canvas width (with padding), shrinking the font
    // until the block stays reasonably short.
    const wrap = (): string[] => {
      const maxWidth = w * 0.92;
      const lines: string[] = [];
      for (const paragraph of text.split('\n')) {
        let line = '';
        for (const word of paragraph.split(/\s+/).filter(Boolean)) {
          const trial = line ? `${line} ${word}` : word;
          if (ctx.measureText(trial).width > maxWidth && line) {
            lines.push(line);
            line = word;
          } else {
            line = trial;
          }
        }
        if (line) lines.push(line);
      }
      return lines.length ? lines : [text];
    };
    let lines = wrap();
    while (lines.length > 3 && fontPx > 12) {
      fontPx = Math.round(fontPx * 0.85);
      setFont();
      lines = wrap();
    }
    const lineHeight = fontPx * 1.18;
    const blockH = lines.length * lineHeight;
    const pad = fontPx * 0.45;
    const y0 = opts.position === 'bottom' ? h - blockH - pad : pad;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    lines.forEach((line, i) => {
      const y = y0 + i * lineHeight;
      ctx.strokeStyle = 'rgba(0,0,0,0.85)';
      ctx.lineWidth = Math.max(2, fontPx / 6);
      ctx.strokeText(line, w / 2, y);
      ctx.fillStyle = opts.color;
      ctx.fillText(line, w / 2, y);
    });
    // The caption may have pushed the encoded size over the cap; shrink
    // the whole thing until it fits again.
    for (const maxDim of [512, 384, 256, 192, 128]) {
      const scaled = drawFit(
        (await loadImage(canvas.toDataURL())),
        maxDim,
        false
      );
      const url = await canvasToDataUrl(scaled);
      if (url && url.length <= MAX_STICKER_CHARS && safeStickerImage(url)) {
        return { ...sticker, image: url };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Whether the local packs have been loaded from IndexedDB yet. */
export function localPacksLoaded(): boolean {
  return loaded;
}
