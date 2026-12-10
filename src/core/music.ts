import type { MusicState } from './bindings';
import { settings } from './settings';

/**
 * Local synchronized playback for the shared music queue.
 *
 * Nothing is streamed over WebRTC: the server broadcasts queue state plus
 * timing anchors (`started_at_ms`, `position_sec`, `server_now_ms`) and
 * every listening client plays the same YouTube video in its own embedded
 * player, seeking to the expected position. The player host element is
 * attached once by `Room.svelte` and is never reparented or unmounted —
 * moving an iframe in the DOM reloads it (the same trap as `<video>` in
 * the stage). It renders at 4×4 with opacity 0.01 rather than
 * `display:none`, so Chromium does not throttle/suspend it.
 */

interface YtPlayer {
  loadVideoById(args: { videoId: string; startSeconds?: number }): void;
  cueVideoById(args: { videoId: string; startSeconds?: number }): void;
  playVideo(): void;
  pauseVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  getCurrentTime(): number;
  getPlayerState(): number;
  setVolume(volume: number): void;
}

interface YtStateEvent {
  data: number;
}

interface YtErrorEvent {
  data: number;
}

interface YtApi {
  Player: new (
    el: HTMLElement,
    opts: {
      width: number;
      height: number;
      playerVars?: Record<string, string | number>;
      events?: {
        onReady?: () => void;
        onStateChange?: (e: YtStateEvent) => void;
        onError?: (e: YtErrorEvent) => void;
      };
    }
  ) => YtPlayer;
  ready(cb: () => void): void;
}

declare global {
  interface Window {
    YT?: YtApi;
    onYouTubeIframeAPIReady?: () => void;
  }
}

const PLAYER_ENDED = 0;
const PLAYER_PLAYING = 1;
const PLAYER_PAUSED = 2;
const PLAYER_CUED = 5;
/** Seek-correct when local playback drifts this far from the server anchor. */
const DRIFT_TOLERANCE_SEC = 1.0;

export interface MusicHandlers {
  /** The local player reached the end of the track it loaded. */
  onEnded: (itemId: string) => void;
  /** The local player reported an error (embed blocked, not found…). */
  onError: (code: number) => void;
}

let hostEl: HTMLElement | null = null;
let player: YtPlayer | null = null;
let apiPromise: Promise<YtApi | null> | null = null;
let handlers: MusicHandlers | null = null;
let desired: MusicState | null = null;
let listening = false;
/** serverNow − localNow, refreshed whenever a newer state arrives. */
let clockOffsetMs = 0;
let lastServerNowMs = 0;
/** `${itemId}:${videoId}` currently loaded into the player. */
let loadedKey = '';
let loadedItemId = '';
let driftTimer: number | undefined;

export function setMusicHandlers(h: MusicHandlers): void {
  handlers = h;
}

/** Attach the permanent player host element (called once from Room). */
export function attachMusicHost(el: HTMLElement): void {
  if (hostEl === el) return;
  if (hostEl) {
    // A fresh Room mount (rejoin) replaced the DOM node: the old player
    // died with it, so build a new one into the new host.
    player = null;
    loadedKey = '';
    loadedItemId = '';
  }
  hostEl = el;
  if (desired) void ensurePlayer();
}

/** Expected playback position (seconds) for `state` right now. */
export function musicExpectedPosition(state: MusicState): number {
  if (state.status !== 'playing') return state.position_sec;
  const elapsed = Math.max(0, Date.now() + clockOffsetMs - state.started_at_ms) / 1000;
  return state.position_sec + elapsed;
}

export function applyMusicState(state: MusicState | null): void {
  desired = state;
  if (state && state.server_now_ms >= lastServerNowMs && state.server_now_ms > 0) {
    lastServerNowMs = state.server_now_ms;
    clockOffsetMs = state.server_now_ms - Date.now();
  }
  if (state) void ensurePlayer().then(() => syncDesired());
  else syncDesired();
}

export function setMusicListening(on: boolean): void {
  listening = on;
  if (on) void ensurePlayer().then(() => syncDesired());
  else syncDesired();
}

/** Silence local playback (session drop/teardown). The player element and
 * API stay loaded; the next `applyMusicState` reloads from the anchor. */
export function stopMusicLocal(): void {
  listening = false;
  desired = null;
  loadedKey = '';
  loadedItemId = '';
  try {
    player?.pauseVideo();
  } catch {
    /* player not ready */
  }
}

export function setMusicPlayerVolume(volumePct: number): void {
  try {
    player?.setVolume(Math.max(0, Math.min(100, Math.round(volumePct))));
  } catch {
    /* player not ready */
  }
}

function loadApi(): Promise<YtApi | null> {
  if (window.YT) return Promise.resolve(window.YT);
  if (apiPromise) return apiPromise;
  apiPromise = new Promise<YtApi | null>((resolve) => {
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previous?.();
      resolve(window.YT ?? null);
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    script.onerror = () => resolve(null);
    document.head.appendChild(script);
    // Never hang forever on a blocked network.
    window.setTimeout(() => resolve(window.YT ?? null), 10_000);
  });
  return apiPromise;
}

async function ensurePlayer(): Promise<YtPlayer | null> {
  if (player) return player;
  if (!hostEl) return null;
  const api = await loadApi();
  if (!api || !hostEl) return null;
  // `hostEl` may have been restarted while awaiting; only build once.
  if (player) return player;
  player = new api.Player(hostEl, {
    width: 4,
    height: 4,
    playerVars: {
      playsinline: 1,
      rel: 0,
      modestbranding: 1,
      origin: window.location.origin
    },
    events: {
      onReady: () => {
        setMusicPlayerVolume(settings.get().musicVolume);
        startDriftTicker();
        syncDesired();
      },
      onStateChange: (e) => {
        if (e.data === PLAYER_ENDED && loadedItemId) handlers?.onEnded(loadedItemId);
      },
      onError: (e) => handlers?.onError(e.data)
    }
  });
  return player;
}

function startDriftTicker(): void {
  if (driftTimer !== undefined) return;
  driftTimer = window.setInterval(() => {
    if (!player || !listening) return;
    const st = desired;
    if (!st?.current || st.status !== 'playing') return;
    if (loadedKey !== `${st.current.id}:${st.current.video_id}`) return;
    try {
      if (player.getPlayerState() !== PLAYER_PLAYING) return;
      const expected = musicExpectedPosition(st);
      const actual = player.getCurrentTime();
      if (Number.isFinite(actual) && Math.abs(actual - expected) > DRIFT_TOLERANCE_SEC) {
        player.seekTo(Math.max(0, expected), true);
      }
    } catch {
      /* player mid-teardown */
    }
  }, 2000);
}

/** Bring the local player in line with the last applied state/listening. */
function syncDesired(): void {
  if (!player) return;
  const st = desired;
  if (!listening || !st?.current || st.status === 'stopped') {
    try {
      player.pauseVideo();
    } catch {
      /* player not ready */
    }
    loadedKey = '';
    loadedItemId = '';
    return;
  }
  const key = `${st.current.id}:${st.current.video_id}`;
  const expected = Math.max(0, musicExpectedPosition(st));
  try {
    if (loadedKey !== key) {
      loadedKey = key;
      loadedItemId = st.current.id;
      setMusicPlayerVolume(settings.get().musicVolume);
      if (st.status === 'paused') {
        player.cueVideoById({ videoId: st.current.video_id, startSeconds: expected });
      } else {
        player.loadVideoById({ videoId: st.current.video_id, startSeconds: expected });
      }
      return;
    }
    const ps = player.getPlayerState();
    if (st.status === 'paused') {
      if (ps === PLAYER_PLAYING) player.pauseVideo();
      return;
    }
    // status === 'playing', same item loaded.
    if (ps === PLAYER_CUED) {
      // Was cued while paused; jump to the live anchor and play.
      player.loadVideoById({ videoId: st.current.video_id, startSeconds: expected });
    } else if (ps === PLAYER_PAUSED) {
      player.seekTo(expected, true);
      player.playVideo();
    } else if (ps === PLAYER_PLAYING) {
      const actual = player.getCurrentTime();
      if (Number.isFinite(actual) && Math.abs(actual - expected) > DRIFT_TOLERANCE_SEC + 0.5) {
        player.seekTo(expected, true);
      }
    }
  } catch {
    /* player mid-teardown; the next state broadcast re-syncs */
  }
}
