/**
 * Per-person playback preferences, persisted by the peer's stable
 * `clientId` (the same identity chat history and stage layout use), so a
 * volume/mute choice follows the person into any room and across restarts.
 * The audio engine itself stays keyed by the per-connection session id;
 * controller.ts translates between the two (apply on Welcome/join, persist
 * on change). Peers without a clientId (older clients send '') get no
 * entry here and keep the in-session behaviour.
 *
 * Stored under a dedicated `lanvoice.*` localStorage key (wiped by the
 * full app reset together with settings/history) instead of inside
 * `Settings`: volume slider drags fire constantly, and rewriting the
 * whole settings JSON (avatar included) plus notifying every settings
 * subscriber on each tick would be wasteful.
 */

export interface PeerAudioPrefs {
  /** Microphone gain, 0..2 (the UI sliders' range). */
  volume: number;
  /** Screen-share audio gain, 0..2, independent of `volume`. */
  screenVolume: number;
  /** "Muted for me only" — applies to the microphone key only. */
  localMuted: boolean;
  /** Last change time (ms), for LRU eviction past the entry cap. */
  updatedAt: number;
}

export type PeerAudioSettings = Omit<PeerAudioPrefs, 'updatedAt'>;

const KEY = 'lanvoice.peerAudio.v1';
export const MAX_PEER_AUDIO_ENTRIES = 512;
/** Upper bound of every volume slider in the UI. */
const MAX_VOLUME = 2;
/** Same shape as a generated client id (see `validClientId` in settings.ts). */
const CLIENT_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;

function clampVolume(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(MAX_VOLUME, Math.max(0, value))
    : 1;
}

/** Validate one stored entry: volumes clamped to the slider range,
 * anything unusable falls back to the defaults (1 / 1 / not muted). */
export function sanitizePeerAudioPrefs(value: unknown): PeerAudioPrefs | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Partial<PeerAudioPrefs>;
  return {
    volume: clampVolume(v.volume),
    screenVolume: clampVolume(v.screenVolume),
    localMuted: v.localMuted === true,
    updatedAt:
      typeof v.updatedAt === 'number' && Number.isFinite(v.updatedAt)
        ? Math.max(0, v.updatedAt)
        : 0
  };
}

/** Validate the whole stored map: only plausible client ids survive, and
 * the newest `MAX_PEER_AUDIO_ENTRIES` entries win. */
export function sanitizePeerAudioMap(value: unknown): Record<string, PeerAudioPrefs> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const entries: Array<[string, PeerAudioPrefs]> = [];
  for (const [clientId, raw] of Object.entries(value)) {
    if (!CLIENT_ID_PATTERN.test(clientId)) continue;
    const prefs = sanitizePeerAudioPrefs(raw);
    if (prefs) entries.push([clientId, prefs]);
  }
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  return Object.fromEntries(entries.slice(0, MAX_PEER_AUDIO_ENTRIES));
}

let cache: Record<string, PeerAudioPrefs> | null = null;

function loadAll(): Record<string, PeerAudioPrefs> {
  if (cache) return cache;
  try {
    const raw = localStorage.getItem(KEY);
    cache = raw ? sanitizePeerAudioMap(JSON.parse(raw)) : {};
  } catch {
    cache = {};
  }
  return cache;
}

function persist(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    // Storage unavailable/full: the in-memory map still applies this run.
  }
}

/** Stored prefs for one stable client id, or undefined (defaults). */
export function getPeerAudioPrefs(clientId: string): PeerAudioPrefs | undefined {
  if (!CLIENT_ID_PATTERN.test(clientId)) return undefined;
  const prefs = loadAll()[clientId];
  return prefs ? { ...prefs } : undefined;
}

/** Persist one person's prefs. An entry back at the defaults (100% / 100%
 * / not muted) is dropped — absence already means defaults. */
export function rememberPeerAudioPrefs(clientId: string, prefs: PeerAudioSettings): void {
  if (!CLIENT_ID_PATTERN.test(clientId)) return;
  const clean = sanitizePeerAudioPrefs({ ...prefs, updatedAt: Date.now() });
  if (!clean) return;
  const all = loadAll();
  if (clean.volume === 1 && clean.screenVolume === 1 && !clean.localMuted) {
    delete all[clientId];
  } else {
    all[clientId] = clean;
    if (Object.keys(all).length > MAX_PEER_AUDIO_ENTRIES) {
      const entries = Object.entries(all).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
      cache = Object.fromEntries(entries.slice(0, MAX_PEER_AUDIO_ENTRIES));
    }
  }
  persist();
}
