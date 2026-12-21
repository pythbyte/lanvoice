import { toggleCamera, toggleScreen, watch, watchCam } from './controller';
import { resolveScreenQuality, settings } from './settings';
import { broadcastViewers, local, localStats, peers, peerStats, presentedFps, session } from './state';
import { writable } from './store';
import { tr } from './i18n';

/**
 * Single source of truth for everything the stage renders: live tiles and
 * not-yet-watched stream offers, plus the persisted free-window layout.
 *
 * The sender only streams to viewers who pressed "watch", so an offer can
 * never show a live preview — it is a card until the user subscribes, at
 * which point the tile takes the card's exact place (same stable key).
 *
 * Offers never open the stage by themselves: someone starting a share must
 * not pop the stage open for everyone. The stage appears only after the
 * local user explicitly pressed "watch" (chat strip / context menu / a card
 * on an already-open stage) or turned on their own camera/screen. Offer
 * cards inside the stage then sit next to the live windows.
 *
 * Persistence scope (decided): the layout is GLOBAL (one localStorage entry,
 * not per room/server/channel — a "room" has no stable identity here), while
 * individual windows are keyed by the owner's stable clientId
 * (`clientId:screen` / `clientId:cam`), so a person's window returns to its
 * place across reconnects and rooms. Peers without a clientId (older
 * builds) fall back to their session peerId, which rotates per session.
 */

// ---------------------------------------------------------------------------
// Tiles & offers (derived from peers/local/stats/settings)
// ---------------------------------------------------------------------------

export interface TileStats {
  rttMs: number | null;
  lossPct: number | null;
  fps: number | null;
  sentFps?: number | null;
  sentFpsMax?: number | null;
  width: number | null;
  height: number | null;
  bitrateKbps: number | null;
}

export type StreamKind = 'screen' | 'cam';

export interface StageTile {
  /** Runtime key (`peerId:screen`, `local-screen`). Changes every session. */
  key: string;
  /** Stable key for layout persistence (`clientId:screen`, `local:screen`). */
  stableKey: string;
  stream: MediaStream;
  label: string;
  kind: StreamKind;
  isLocal: boolean;
  mirror?: boolean;
  wide?: boolean;
  /** Runtime session id of the owner; '' for own tiles. */
  peerId: string;
  /** Stable client identity of the owner ('' when the peer sends none). */
  clientId: string;
  stats?: TileStats | null;
  preset?: string;
  /** For our own tiles: who is watching this broadcast right now (resolved
   * from broadcastViewers + peers). Empty/absent on remote tiles. */
  viewers?: TileViewer[];
}

export interface TileViewer {
  id: string;
  name: string;
  avatar: string | null;
  speaking: boolean;
}

export interface StreamOffer {
  /** Runtime key, same shape as the tile key it will become. */
  key: string;
  stableKey: string;
  peerId: string;
  clientId: string;
  name: string;
  avatar: string | null;
  kind: StreamKind;
  /** Short stage label, e.g. "Anna — экран". */
  label: string;
  /** Tooltip for the watch button, e.g. "Anna показывает экран · 1080p — смотреть". */
  chatLabel: string;
  preset?: string;
  /** First appearance (ms epoch) determines the order above the conversation. */
  since: number;
}

export const stageTiles = writable<StageTile[]>([]);
export const streamOffers = writable<StreamOffer[]>([]);
/** First-seen timestamp per offer stable key, for stable banner order. */
const offerSince = new Map<string, number>();
/**
 * The stage occupies space only when there is a live tile (including own
 * camera/screen) or the local user has pressed "watch" on something whose
 * track has not landed yet. Mere offers (somebody else started sharing)
 * deliberately do NOT open the stage — see the module doc above.
 */
export const stageVisible = writable<boolean>(false);

function stableKey(clientId: string, peerId: string, kind: StreamKind): string {
  return `${clientId || `peer-${peerId}`}:${kind}`;
}

/** Resolve tracked viewer ids to display info; ids whose peer is gone are
 * dropped (the controller also removes them on leave/link-drop). */
function resolveViewers(tracked: Record<string, boolean>): TileViewer[] {
  const all = peers.get();
  const out: TileViewer[] = [];
  for (const id of Object.keys(tracked)) {
    const p = all[id];
    if (p) out.push({ id, name: p.name, avatar: p.avatar, speaking: p.speaking });
  }
  return out;
}

function recomputeStage(): void {
  const ses = session.get();
  const set = settings.get();
  const loc = local.get();
  const ls = localStats.get();
  const psAll = peerStats.get();
  const shown = presentedFps.get();
  const here = Object.values(peers.get()).filter((p) => p.channel === ses.channel);

  // The local badge shows the captured source height; per-viewer
  // downscaling (if any) is visible in the tile's live stats instead.
  const localPreset = (() => {
    const q = resolveScreenQuality(set);
    return q.height > 0 ? `${q.height}p` : '';
  })();

  const trackedViewers = broadcastViewers.get();
  const tiles: StageTile[] = [];
  if (loc.screen) {
    const s = ls.screen;
    tiles.push({
      key: 'local-screen',
      stableKey: 'local:screen',
      stream: loc.screen,
      label: tr('{meName} — экран', { meName: ses.meName }),
      kind: 'screen',
      isLocal: true,
      wide: true,
      peerId: '',
      clientId: set.clientId,
      preset: localPreset,
      viewers: resolveViewers(trackedViewers.screen),
      stats: {
        rttMs: ls.rttMs,
        lossPct: ls.lossPct,
        fps: shown['local-screen'] ?? null,
        sentFps: s.sentFps,
        sentFpsMax: s.sentFpsMax,
        width: s.width,
        height: s.height,
        bitrateKbps: s.sentBitrateKbps
      }
    });
  }
  if (loc.cam) {
    const s = ls.cam;
    tiles.push({
      key: 'local-cam',
      stableKey: 'local:cam',
      stream: loc.cam,
      label: ses.meName,
      kind: 'cam',
      isLocal: true,
      mirror: true,
      peerId: '',
      clientId: set.clientId,
      viewers: resolveViewers(trackedViewers.cam),
      stats: {
        rttMs: ls.rttMs,
        lossPct: ls.lossPct,
        fps: shown['local-cam'] ?? null,
        sentFps: s.sentFps,
        sentFpsMax: s.sentFpsMax,
        width: s.width,
        height: s.height,
        bitrateKbps: s.sentBitrateKbps
      }
    });
  }

  const offers: StreamOffer[] = [];
  for (const p of here) {
    const ps = psAll[p.id];
    if (p.state.screen && p.watching && p.screen) {
      const s = ps?.screen;
      tiles.push({
        key: `${p.id}:screen`,
        stableKey: stableKey(p.clientId, p.id, 'screen'),
        stream: p.screen,
        label: tr('{name} — экран', { name: p.name }),
        kind: 'screen',
        isLocal: false,
        wide: true,
        peerId: p.id,
        clientId: p.clientId,
        preset:
          p.state.screen_height > 0
            ? `${p.state.screen_height}p`
            : s?.height
              ? `${s.height}p`
              : '',
        stats: s
          ? {
              rttMs: ps?.rttMs ?? null,
              lossPct: s.lossPct,
              fps: shown[`${p.id}:screen`] ?? s.fps,
              width: s.width,
              height: s.height,
              bitrateKbps: s.bitrateKbps
            }
          : null
      });
    }
    if (p.state.camera && p.camWatching && p.cam) {
      const s = ps?.cam;
      tiles.push({
        key: `${p.id}:cam`,
        stableKey: stableKey(p.clientId, p.id, 'cam'),
        stream: p.cam,
        label: p.name,
        kind: 'cam',
        isLocal: false,
        mirror: true,
        peerId: p.id,
        clientId: p.clientId,
        stats: s
          ? {
              rttMs: ps?.rttMs ?? null,
              lossPct: s.lossPct,
              fps: shown[`${p.id}:cam`] ?? s.fps,
              width: s.width,
              height: s.height,
              bitrateKbps: s.bitrateKbps
            }
          : null
      });
    }
    if (p.state.screen && !p.watching) {
      offers.push({
        key: `${p.id}:screen`,
        stableKey: stableKey(p.clientId, p.id, 'screen'),
        peerId: p.id,
        clientId: p.clientId,
        name: p.name,
        avatar: p.avatar,
        kind: 'screen',
        label: tr('{name} — экран', { name: p.name }),
        chatLabel: p.state.screen_height ? tr('{name} показывает экран · {height}p — смотреть', { name: p.name, height: p.state.screen_height }) : tr('{name} показывает экран — смотреть', { name: p.name }),
        preset: p.state.screen_height > 0 ? `${p.state.screen_height}p` : '',
        since: 0
      });
    }
    if (p.state.camera && !p.camWatching) {
      offers.push({
        key: `${p.id}:cam`,
        stableKey: stableKey(p.clientId, p.id, 'cam'),
        peerId: p.id,
        clientId: p.clientId,
        name: p.name,
        avatar: p.avatar,
        kind: 'cam',
        label: p.name,
        chatLabel: tr('{name} включил камеру — смотреть', { name: p.name }),
        since: 0
      });
    }
  }

  // Stamp each offer with when it first appeared (and forget gone ones, so
  // a later re-share gets a new position in the offer list).
  const nowTs = Date.now();
  const seenOffers = new Set<string>();
  for (const o of offers) {
    seenOffers.add(o.stableKey);
    if (!offerSince.has(o.stableKey)) offerSince.set(o.stableKey, nowTs);
    o.since = offerSince.get(o.stableKey)!;
  }
  for (const k of [...offerSince.keys()]) {
    if (!seenOffers.has(k)) offerSince.delete(k);
  }

  stageTiles.set(tiles);
  streamOffers.set(offers);
  // Open instantly on the watch *intent* (flag set synchronously by
  // watch/watchCam), not only once the sender's track arrives — otherwise
  // pressing "Смотреть" would appear to do nothing for a beat. Offers
  // alone never open the stage. `watching`/`camWatching` are cleared by
  // the controller when the share stops or the link drops, so a stale
  // flag cannot hold an empty stage open.
  const wantsWatch = here.some(
    (p) => (p.state.screen && p.watching) || (p.state.camera && p.camWatching)
  );
  stageVisible.set(tiles.length > 0 || wantsWatch);
}

for (const store of [peers, session, local, localStats, peerStats, presentedFps, settings, broadcastViewers]) {
  store.subscribe(recomputeStage);
}

/** Compact one-line summary for a tile header: preset + live numbers. */
export function formatTileMeta(tile: Pick<StageTile, 'stats' | 'preset'>): string {
  const stats = tile.stats;
  const parts: string[] = [];
  if (tile.preset) parts.push(tile.preset);
  if (stats?.rttMs !== null && stats?.rttMs !== undefined) parts.push(tr('{ms} мс', { ms: Math.round(stats.rttMs) }));
  if (stats?.fps !== null && stats?.fps !== undefined) parts.push(tr('{fps} к/с', { fps: stats.fps }));
  if (stats?.sentFps !== null && stats?.sentFps !== undefined) {
    const max = stats.sentFpsMax ?? stats.sentFps;
    const range = max > stats.sentFps ? `${stats.sentFps}–${max}` : `${max}`;
    parts.push(tr('зрителям {range} к/с', { range }));
  }
  if (stats?.lossPct !== null && stats?.lossPct !== undefined && stats.lossPct >= 0.5) {
    parts.push(tr('потери {percent}%', { percent: stats.lossPct.toFixed(stats.lossPct < 10 ? 1 : 0) }));
  }
  if (stats?.bitrateKbps) {
    parts.push(
      stats.bitrateKbps >= 1000
        ? tr('{mbps} Мбит/с', { mbps: (stats.bitrateKbps / 1000).toFixed(1) })
        : tr('{bitrateKbps} кбит/с', { bitrateKbps: stats.bitrateKbps })
    );
  }
  return parts.join(' · ');
}

/** Engine volume key for a tile: screen shares have their own gain channel. */
export function tileVolumeKey(tile: Pick<StageTile, 'peerId' | 'kind'>): string {
  if (!tile.peerId) return '';
  return tile.kind === 'screen' ? `${tile.peerId}:screen` : tile.peerId;
}

// ---------------------------------------------------------------------------
// Watch / minimize / close actions (shared by chat strip, cards, windows)
// ---------------------------------------------------------------------------

/** Subscribe to an offered stream. Clears any minimized flag so the free
 * window expands back into a live tile at the same place. */
export function watchOffer(offer: StreamOffer): void {
  setWindowMinimized(offer.stableKey, false);
  if (offer.kind === 'cam') watchCam(offer.peerId, true);
  else watch(offer.peerId, true);
}

/** Subscribe/unsubscribe by peer (context menu): subscribing also clears a
 * persisted minimized flag so the free window opens expanded. */
export function watchPeerStream(
  peer: { id: string; clientId: string },
  kind: StreamKind,
  on: boolean
): void {
  if (on) setWindowMinimized(stableKey(peer.clientId, peer.id, kind), false);
  if (kind === 'cam') watchCam(peer.id, on);
  else watch(peer.id, on);
}

function unsubscribeTile(tile: StageTile): void {
  if (!tile.peerId) return;
  if (tile.kind === 'cam') watchCam(tile.peerId, false);
  else watch(tile.peerId, false);
}

/** Stop watching one tile's stream (context menu). Unlike minimize this
 * leaves the window placement/expanded state untouched — the tile just
 * becomes an offer card again (or the stage closes if it was the last). */
export function stopWatchingTile(tile: StageTile): void {
  unsubscribeTile(tile);
}

/** Stop watching every remote screen/camera. */
export function stopWatchingAll(): void {
  for (const p of Object.values(peers.get())) {
    if (p.watching) watch(p.id, false);
    if (p.camWatching) watchCam(p.id, false);
  }
}

/** The stage exit button: leave completely — stop watching everything
 * remote AND end our own broadcast (screen share and camera), so the
 * stage closes instead of staying open on our own preview. */
export function exitStage(): void {
  stopWatchingAll();
  const loc = local.get();
  if (loc.screen) void toggleScreen();
  if (loc.cam) void toggleCamera();
}

/** Minimize = collapse to a card + unsubscribe (remote tiles). This saves
 * the sender a mesh stream per viewer. Own tiles only collapse locally. */
export function minimizeTile(tile: StageTile): void {
  setWindowMinimized(tile.stableKey, true);
  unsubscribeTile(tile);
}

/** Close = unsubscribe AND forget the placement; the offer card that
 * appears next gets a fresh spot instead of reopening collapsed. */
export function closeTile(tile: StageTile): void {
  removeWindow(tile.stableKey);
  unsubscribeTile(tile);
}

// ---------------------------------------------------------------------------
// Layout: mode + window rectangles (fractions of the stage canvas), persisted
// ---------------------------------------------------------------------------

export type StageMode = 'grid' | 'free' | 'focus';

/** Window rectangle in fractions (0..1) of the stage canvas, so the layout
 * survives window resizes and fullscreen switches. */
export interface WindowLayout {
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  minimized: boolean;
  /** Always on top of non-pinned windows. */
  pinned: boolean;
  /** Keep the 16:9 video aspect while resizing. */
  aspectLocked: boolean;
}

export interface StageLayout {
  mode: StageMode;
  windows: Record<string, WindowLayout>;
  /** Snap free windows to edges / a 16 px grid while dragging & resizing. */
  snap: boolean;
  /** Stable key of the tile promoted in focus mode / fullscreen. */
  focusKey: string | null;
}

/** Header height of a free window in px; aspect math counts on it. */
export const WINDOW_HEADER_H = 34;

const LAYOUT_KEY = 'lanvoice.stageLayout.v2';
/** One-time flag for the default-mode change free -> focus (see loadLayout). */
const FOCUS_DEFAULT_KEY = 'lanvoice.stageLayout.focusDefault';

const clamp01 = (v: number, fallback: number): number =>
  Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback;

function loadLayout(): StageLayout {
  const empty: StageLayout = {
    mode: 'focus',
    windows: {},
    snap: true,
    focusKey: null
  };
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? '{}') as Record<string, unknown>;
    let mode =
      raw.mode === 'free' || raw.mode === 'focus' || raw.mode === 'grid'
        ? (raw.mode as StageMode)
        : 'focus';
    // One-time migration: existing installs have 'free' saved — the old
    // default, indistinguishable from an explicit choice. Flip it to
    // 'focus' once; after that, switching back to 'free' persists.
    if (!localStorage.getItem(FOCUS_DEFAULT_KEY)) {
      localStorage.setItem(FOCUS_DEFAULT_KEY, '1');
      if (mode === 'free') mode = 'focus';
    }
    const windows: Record<string, WindowLayout> = {};
    const rawWindows = (raw.windows ?? {}) as Record<string, Record<string, unknown>>;
    if (rawWindows && typeof rawWindows === 'object') {
      for (const [key, w] of Object.entries(rawWindows)) {
        if (!w || typeof w !== 'object') continue;
        const num = (k: string, fb: number) => (typeof w[k] === 'number' ? (w[k] as number) : fb);
        windows[key] = {
          x: clamp01(num('x', 0.04), 0.04),
          y: clamp01(num('y', 0.06), 0.06),
          w: Math.min(1, Math.max(0.05, Number.isFinite(num('w', 0.4)) ? num('w', 0.4) : 0.4)),
          h: Math.min(1, Math.max(0.05, Number.isFinite(num('h', 0.4)) ? num('h', 0.4) : 0.4)),
          z: Math.round(num('z', 1)),
          minimized: w.minimized === true,
          pinned: w.pinned === true,
          aspectLocked: w.aspectLocked !== false
        };
      }
    }
    return {
      mode,
      windows,
      snap: raw.snap !== false,
      focusKey: typeof raw.focusKey === 'string' ? raw.focusKey : null
    };
  } catch {
    return empty;
  }
}

export const stageLayout = writable<StageLayout>(loadLayout());

let layoutSaveTimer: number | undefined;
stageLayout.subscribe((value) => {
  if (layoutSaveTimer !== undefined) window.clearTimeout(layoutSaveTimer);
  layoutSaveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(value));
    } catch {
      // Storage unavailable: layout simply does not persist.
    }
  }, 150);
});

export function setStageMode(mode: StageMode): void {
  stageLayout.update((l) => (l.mode === mode ? l : { ...l, mode }));
}

export function setStageSnap(snap: boolean): void {
  stageLayout.update((l) => (l.snap === snap ? l : { ...l, snap }));
}

export function setFocusKey(stableKey: string | null): void {
  stageLayout.update((l) => (l.focusKey === stableKey ? l : { ...l, focusKey: stableKey }));
}

export function updateWindow(stableKey: string, patch: Partial<WindowLayout>): void {
  stageLayout.update((l) => {
    const cur = l.windows[stableKey];
    if (!cur) return l;
    const next: WindowLayout = {
      ...cur,
      ...patch,
      x: clamp01(patch.x ?? cur.x, cur.x),
      y: clamp01(patch.y ?? cur.y, cur.y),
      w: Math.min(1, Math.max(0.05, patch.w ?? cur.w)),
      h: Math.min(1, Math.max(0.05, patch.h ?? cur.h))
    };
    return { ...l, windows: { ...l.windows, [stableKey]: next } };
  });
}

export function setWindowMinimized(stableKey: string, minimized: boolean): void {
  const cur = stageLayout.get().windows[stableKey];
  if (!cur || cur.minimized === minimized) return;
  updateWindow(stableKey, { minimized });
}

export function removeWindow(stableKey: string): void {
  stageLayout.update((l) => {
    if (!(stableKey in l.windows)) return l;
    const windows = { ...l.windows };
    delete windows[stableKey];
    return { ...l, windows, focusKey: l.focusKey === stableKey ? null : l.focusKey };
  });
}

/** Raise a window above all others (pinned windows render above anyway). */
export function bringToFront(stableKey: string): void {
  const windows = stageLayout.get().windows;
  const cur = windows[stableKey];
  if (!cur) return;
  const maxZ = Math.max(0, ...Object.values(windows).map((w) => w.z));
  if (cur.z >= maxZ) return;
  updateWindow(stableKey, { z: maxZ + 1 });
}

interface PxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function overlaps(a: PxRect, b: PxRect, margin = 8): boolean {
  return (
    a.x - margin < b.x + b.w &&
    a.x + a.w + margin > b.x &&
    a.y - margin < b.y + b.h &&
    a.y + a.h + margin > b.y
  );
}

const clampPx = (v: number, min: number, max: number): number =>
  Math.min(Math.max(v, min), Math.max(min, max));

function intersectionArea(a: PxRect, b: PxRect): number {
  const w = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const h = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return w * h;
}

/** Candidate top-left positions snug against existing windows' edges (and
 * the canvas corners), in reading order. Edge-derived candidates find
 * pockets that a coarse placement grid aligned to the new window's size
 * would miss between arbitrarily dragged windows. */
function candidatePositions(
  wPx: number,
  hPx: number,
  occupied: PxRect[],
  stageW: number,
  stageH: number
): PxRect[] {
  const maxX = Math.max(8, stageW - wPx - 8);
  const maxY = Math.max(8, stageH - hPx - 8);
  const xs = new Set<number>([8, maxX]);
  const ys = new Set<number>([8, maxY]);
  for (const o of occupied) {
    xs.add(Math.round(o.x + o.w + 8));
    xs.add(Math.round(o.x - wPx - 8));
    ys.add(Math.round(o.y + o.h + 8));
    ys.add(Math.round(o.y - hPx - 8));
  }
  const xList = [...xs].filter((x) => x >= 8 && x <= maxX).sort((a, b) => a - b);
  const yList = [...ys].filter((y) => y >= 8 && y <= maxY).sort((a, b) => a - b);
  const out: PxRect[] = [];
  for (const y of yList) {
    for (const x of xList) out.push({ x, y, w: wPx, h: hPx });
  }
  return out;
}

function findFreeSpot(
  wPx: number,
  hPx: number,
  occupied: PxRect[],
  stageW: number,
  stageH: number
): PxRect | null {
  for (const rect of candidatePositions(wPx, hPx, occupied, stageW, stageH)) {
    if (!occupied.some((o) => overlaps(rect, o))) return rect;
  }
  return null;
}

/** Placement for a new window: first free spot at the preferred size
 * (shrinking progressively to fit a pocket instead of covering a window),
 * else the spot with the least overlap — so a new stream never lands
 * hidden behind an existing tile when any free space exists. */
function pickPlacement(
  kind: StreamKind,
  occupied: PxRect[],
  stageW: number,
  stageH: number
): PxRect {
  const maxW = Math.max(120, stageW - 16);
  let wPx =
    kind === 'screen'
      ? clampPx(stageW * 0.48, Math.min(260, maxW), Math.min(640, maxW))
      : clampPx(stageW * 0.34, Math.min(220, maxW), Math.min(460, maxW));
  let hPx = (wPx * 9) / 16 + WINDOW_HEADER_H;
  if (hPx > stageH - 16) {
    hPx = Math.max(110, stageH - 16);
    wPx = Math.min(wPx, Math.max(120, ((hPx - WINDOW_HEADER_H) * 16) / 9));
  }
  wPx = Math.min(wPx, Math.max(80, stageW - 16));

  for (const scale of [1, 0.85, 0.7, 0.55, 0.4]) {
    const w = wPx * scale;
    const h = (w * 9) / 16 + WINDOW_HEADER_H;
    if (w < 160 || h < 100) continue;
    const spot = findFreeSpot(w, h, occupied, stageW, stageH);
    if (spot) return spot;
  }

  // Canvas is genuinely full at every reasonable size: take the position
  // with the smallest total overlap (new windows also get top z, so they
  // stay visible), preferring the classic cascade offsets on ties.
  const candidates = candidatePositions(wPx, hPx, occupied, stageW, stageH);
  for (let k = 0; k < 6; k++) {
    const off = 16 + k * 24;
    candidates.push({
      x: Math.min(off, Math.max(8, stageW - wPx - 8)),
      y: Math.min(off, Math.max(8, stageH - hPx - 8)),
      w: wPx,
      h: hPx
    });
  }
  let best = candidates[0] ?? { x: 8, y: 8, w: wPx, h: hPx };
  let bestArea = Infinity;
  for (const rect of candidates) {
    const area = occupied.reduce((sum, o) => sum + intersectionArea(rect, o), 0);
    if (area < bestArea) {
      bestArea = area;
      best = rect;
    }
  }
  return best;
}

/** Give every visible stable key (tile or offer) a window rectangle if it
 * lacks one. Cards and the tiles they turn into share the key, hence the
 * same rectangle. Call only from effects, never during render. */
export function ensureWindowPlacements(
  inputs: { stableKey: string; kind: StreamKind }[],
  stageW: number,
  stageH: number
): void {
  if (stageW < 50 || stageH < 50 || inputs.length === 0) return;
  const missing = inputs.filter((i) => !(i.stableKey in stageLayout.get().windows));
  if (missing.length === 0) return;
  stageLayout.update((l) => {
    const windows = { ...l.windows };
    const visibleKeys = new Set(inputs.map((i) => i.stableKey));
    const occupied: PxRect[] = Object.entries(windows)
      .filter(([k]) => visibleKeys.has(k))
      .map(([, w]) => ({
        x: w.x * stageW,
        y: w.y * stageH,
        w: w.w * stageW,
        // A minimized window only occupies its header strip.
        h: w.minimized ? WINDOW_HEADER_H : w.h * stageH
      }));
    let maxZ = Math.max(0, ...Object.values(windows).map((w) => w.z));
    for (const input of missing) {
      if (windows[input.stableKey]) continue;
      const rect = pickPlacement(input.kind, occupied, stageW, stageH);
      occupied.push(rect);
      maxZ += 1;
      windows[input.stableKey] = {
        x: rect.x / stageW,
        y: rect.y / stageH,
        w: rect.w / stageW,
        h: rect.h / stageH,
        z: maxZ,
        minimized: false,
        pinned: false,
        aspectLocked: true
      };
    }
    return { ...l, windows };
  });
}

/** Re-derive aspect-locked windows' heights for a new canvas size. Rects
 * are canvas fractions, so when the canvas aspect changes (OS window
 * resize, cinema mode widening the stage) the stored h fraction suddenly
 * no longer yields the locked 16:9 body — the window looks stretched
 * until the next resize drag recomputes it. Width and x stay untouched
 * (horizontal proportions survive); h follows from w (body = total minus
 * header, clamped into the canvas) and y is clamped back inside. Minimized
 * windows are normalized too, so restoring them keeps the aspect. Call
 * from effects on canvas size changes, never during render. */
export function normalizeAspectLockedWindows(stageW: number, stageH: number): void {
  if (stageW <= 0 || stageH <= 0) return;
  const patches: { key: string; h: number; y: number }[] = [];
  for (const [key, win] of Object.entries(stageLayout.get().windows)) {
    if (!win.aspectLocked) continue;
    const wPx = win.w * stageW;
    const hPx = Math.min(
      stageH,
      Math.max(WINDOW_HEADER_H + 20, (wPx * 9) / 16 + WINDOW_HEADER_H)
    );
    const h = hPx / stageH;
    const y = Math.min(Math.max(0, win.y), Math.max(0, 1 - h));
    if (Math.abs(h - win.h) > 1e-4 || Math.abs(y - win.y) > 1e-4) {
      patches.push({ key, h, y });
    }
  }
  if (patches.length === 0) return;
  stageLayout.update((l) => {
    const windows = { ...l.windows };
    for (const p of patches) {
      const cur = windows[p.key];
      if (cur) windows[p.key] = { ...cur, h: p.h, y: p.y };
    }
    return { ...l, windows };
  });
}

// ---------------------------------------------------------------------------
// Cinema mode (hide side panels) — session-only, not persisted
// ---------------------------------------------------------------------------

export const cinemaMode = writable<boolean>(false);
