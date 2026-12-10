import type { MusicState } from './bindings';
import { settings } from './settings';
import { musicPlayerDiag, type MusicPlayerDiag } from './state';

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
  getVolume(): number;
  isMuted(): boolean;
  unMute(): void;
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
/** Commands issued before `onReady` are dropped by the API, so nothing is
 * synced (or marked loaded) until the player signals readiness. */
let playerReady = false;
/** True while the pause we last issued is the expected player state —
 * distinguishes "we paused it (server pause / not listening)" from
 * "autoplay was blocked and the player paused itself", which we retry. */
let intentionalPause = false;
let playRetries = 0;
let lastPlayAttemptAt = 0;

function setDiag(patch: Partial<MusicPlayerDiag>): void {
  musicPlayerDiag.update((d) => ({
    api: 'нет',
    ready: false,
    state: null,
    volume: null,
    muted: null,
    error: null,
    ...(d ?? {}),
    ...patch
  }));
}

function refreshDiagAudio(): void {
  if (!player || !playerReady) return;
  try {
    setDiag({ volume: player.getVolume(), muted: player.isMuted() });
  } catch {
    /* player not ready */
  }
}

function pausePlayer(): void {
  intentionalPause = true;
  try {
    player?.pauseVideo();
  } catch {
    /* player not ready */
  }
}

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
    playerReady = false;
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
  pausePlayer();
}

export function setMusicPlayerVolume(volumePct: number): void {
  try {
    const pct = Math.max(0, Math.min(100, Math.round(volumePct)));
    player?.setVolume(pct);
    // Embeds sometimes start muted (autoplay-muted) and setVolume alone
    // does not unmute them — that reads exactly as "timing runs, no sound".
    if (pct > 0) player?.unMute();
    refreshDiagAudio();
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
  setDiag({ api: 'загрузка' });
  const api = await loadApi();
  if (!api || !hostEl) {
    setDiag({ api: 'ошибка загрузки', ready: false });
    return null;
  }
  // `hostEl` may have been restarted while awaiting; only build once.
  if (player) return player;
  setDiag({ api: 'готов', ready: false });
  player = new api.Player(hostEl, {
    width: 4,
    height: 4,
    // No `origin` player var: under Tauri's https scheme the page origin
    // is an internal pseudo-host, which YouTube may reject command
    // postMessages against; omitting it lets the API infer the embedder.
    playerVars: {
      playsinline: 1,
      rel: 0,
      modestbranding: 1
    },
    events: {
      onReady: () => {
        playerReady = true;
        // Delegate the autoplay permissions policy to the iframe so a
        // cross-origin embed may start with sound after the embedder's
        // "Слушать" gesture (the API-created iframe may not carry it).
        try {
          hostEl?.querySelector('iframe')?.setAttribute(
            'allow',
            'autoplay; encrypted-media; picture-in-picture; fullscreen'
          );
        } catch {
          /* host replaced mid-flight */
        }
        setDiag({ ready: true, state: player?.getPlayerState() ?? null });
        setMusicPlayerVolume(settings.get().musicVolume);
        startDriftTicker();
        syncDesired();
      },
      onStateChange: (e) => {
        setDiag({ state: e.data });
        refreshDiagAudio();
        if (e.data === PLAYER_ENDED && loadedItemId) handlers?.onEnded(loadedItemId);
        // The player paused itself while the server wants playback (the
        // classic blocked-autoplay outcome: load issued, no sound, and
        // nothing re-syncs until the next broadcast). Retry a bounded
        // number of times; a user pressing pause in the mini-player wins
        // once the retries are exhausted, and the panel diag shows it.
        if (
          e.data === PLAYER_PAUSED &&
          !intentionalPause &&
          listening &&
          desired?.current &&
          desired.status === 'playing' &&
          playRetries < 5 &&
          Date.now() - lastPlayAttemptAt > 1000
        ) {
          playRetries += 1;
          lastPlayAttemptAt = Date.now();
          intentionalPause = false;
          try {
            player?.seekTo(Math.max(0, musicExpectedPosition(desired)), true);
            player?.playVideo();
          } catch {
            /* player mid-teardown */
          }
        } else if (e.data === PLAYER_PLAYING) {
          playRetries = 0;
          intentionalPause = false;
          refreshDiagAudio();
        }
      },
      onError: (e) => {
        setDiag({ error: e.data });
        handlers?.onError(e.data);
      }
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
  if (!player || !playerReady) return;
  const st = desired;
  if (!listening || !st?.current || st.status === 'stopped') {
    pausePlayer();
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
      intentionalPause = false;
      playRetries = 0;
      setMusicPlayerVolume(settings.get().musicVolume);
      if (st.status === 'paused') {
        player.cueVideoById({ videoId: st.current.video_id, startSeconds: expected });
      } else {
        player.loadVideoById({ videoId: st.current.video_id, startSeconds: expected });
        // loadVideoById autoplays, but say it explicitly: after a blocked
        // first attempt this re-issues play on the next sync pass.
        player.playVideo();
        lastPlayAttemptAt = Date.now();
      }
      return;
    }
    const ps = player.getPlayerState();
    if (st.status === 'paused') {
      if (ps === PLAYER_PLAYING) pausePlayer();
      return;
    }
    // status === 'playing', same item loaded.
    if (ps === -1 || ps === PLAYER_CUED) {
      // Unstarted (a load issued before ready was dropped) or cued while
      // paused: jump to the live anchor and play.
      intentionalPause = false;
      player.loadVideoById({ videoId: st.current.video_id, startSeconds: expected });
      player.playVideo();
      lastPlayAttemptAt = Date.now();
    } else if (ps === PLAYER_PAUSED) {
      intentionalPause = false;
      player.seekTo(expected, true);
      player.playVideo();
      lastPlayAttemptAt = Date.now();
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
