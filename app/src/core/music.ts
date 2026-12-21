import type { MusicState } from './bindings';
import { ipc } from './ipc';
import { experimentalFeaturesEnabled, settings } from './settings';
import { musicPlayerDiag, type MusicPlayerDiag } from './state';
import { tr } from './i18n';

/**
 * Local synchronized playback for the shared music queue.
 *
 * Nothing is streamed over WebRTC: the server broadcasts queue state plus
 * timing anchors (`started_at_ms`, `position_sec`, `server_now_ms`) and
 * every listening client plays the same audio, seeking its local player
 * to the expected position.
 *
 * Playback source: a direct audio stream resolved Rust-side through
 * public Piped/Invidious instances (`yt_audio_url`), played with a plain
 * `HTMLAudioElement`. The official YouTube IFrame player was tried first
 * and abandoned: a large share of music videos carry the owner-set
 * "playback on other websites disabled" flag (player errors 101/150) and
 * no embed trick can play those, while a direct googlevideo stream has
 * no such gate. The cost is instance flakiness, handled Rust-side with a
 * failover list and here with one re-resolve on stream errors.
 */

// Diag state codes mirror the panel's labels (1 playing, 2 paused,
// 3 buffering, 5 ready/cued, 0 ended, -1 unstarted).
const DIAG_ENDED = 0;
const DIAG_PLAYING = 1;
const DIAG_PAUSED = 2;
const DIAG_BUFFERING = 3;
const DIAG_READY = 5;
/** Seek-correct when local playback drifts this far from the server anchor. */
const DRIFT_TOLERANCE_SEC = 1.0;
const MAX_PLAY_RETRIES = 5;
const MAX_STREAM_RETRIES = 2;

export interface MusicHandlers {
  /** The local player reached the end of the track it loaded. */
  onEnded: (itemId: string) => void;
  /** Playback failed with a user-facing explanation. */
  onError: (message: string) => void;
}

let audio: HTMLAudioElement | null = null;
let handlers: MusicHandlers | null = null;
let desired: MusicState | null = null;
let listening = false;
/** serverNow − localNow, refreshed whenever a newer state arrives. */
let clockOffsetMs = 0;
let lastServerNowMs = 0;
/** `${itemId}:${videoId}` we resolved/loaded a stream for. */
let loadedKey = '';
let loadedItemId = '';
/** Bumped whenever the target track changes; stale async resolves check it. */
let resolveGen = 0;
let resolveRetries = 0;
let streamFailed = false;
/** Resolved stream URLs by video id. Resolving (a yt-dlp spawn) takes
 * seconds, so current/next tracks are prefetched on every state
 * broadcast — playback then starts from cache instead of missing the
 * track's opening seconds while the resolver spins up. */
const urlCache = new Map<string, string>();
const urlInflight = new Set<string>();

function cacheSet(videoId: string, url: string): void {
  urlCache.delete(videoId);
  urlCache.set(videoId, url);
  while (urlCache.size > 20) {
    const first = urlCache.keys().next().value;
    if (first === undefined) break;
    urlCache.delete(first);
  }
}

/** Resolve (in the background) and cache a stream URL. Errors are
 * silent here — the real load path surfaces them with diagnostics. */
function prefetchVideo(videoId: string | undefined): void {
  if (!videoId || urlCache.has(videoId) || urlInflight.has(videoId)) return;
  urlInflight.add(videoId);
  ipc
    .ytAudioUrl(videoId)
    .then((stream) => cacheSet(videoId, stream.url))
    .catch(() => undefined)
    .finally(() => urlInflight.delete(videoId));
}
/** True while the pause we last issued is the expected player state —
 * distinguishes "we paused it" from "autoplay was blocked", which we retry. */
let intentionalPause = false;
let playRetries = 0;
let lastPlayAttemptAt = 0;

export function setMusicHandlers(h: MusicHandlers): void {
  handlers = h;
}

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
  if (!audio) return;
  setDiag({ volume: Math.round(audio.volume * 100), muted: audio.muted });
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
  // Warm the resolver for what's playing now and what's next, even
  // before the user presses "Слушать" — resolving mid-track-start is
  // what made playback begin seconds late (and off-anchor). While
  // experimental features are off the integration is hidden entirely,
  // so do not resolve any YouTube streams in the background either.
  if (state?.current && experimentalFeaturesEnabled(settings.get())) {
    prefetchVideo(state.current.video_id);
    prefetchVideo(state.queue[0]?.video_id);
  }
  void syncDesired();
}

export function setMusicListening(on: boolean): void {
  listening = on;
  void syncDesired();
}

/** Silence local playback (session drop/teardown) and drop the stream. */
export function stopMusicLocal(): void {
  listening = false;
  desired = null;
  loadedKey = '';
  loadedItemId = '';
  streamFailed = false;
  resolveGen += 1;
  intentionalPause = true;
  if (audio) {
    try {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    } catch {
      /* already torn down */
    }
  }
}

export function setMusicPlayerVolume(volumePct: number): void {
  if (!audio) return;
  audio.volume = Math.max(0, Math.min(100, volumePct)) / 100;
  refreshDiagAudio();
}

function ensureAudio(): HTMLAudioElement {
  if (audio) return audio;
  const el = new Audio();
  el.preload = 'auto';
  el.volume = Math.max(0, Math.min(100, settings.get().musicVolume)) / 100;
  el.addEventListener('play', () => {
    intentionalPause = false;
    playRetries = 0;
    setDiag({ state: DIAG_PLAYING, ready: true });
    refreshDiagAudio();
    // The seek issued right after `load()` can be lost while the first
    // range request is still in flight (playback then starts at 0:00
    // while everyone else is seconds in). Re-anchor on the first play.
    const st = desired;
    if (
      st?.current &&
      st.status === 'playing' &&
      loadedKey === `${st.current.id}:${st.current.video_id}`
    ) {
      const expected = musicExpectedPosition(st);
      if (Math.abs(el.currentTime - expected) > DRIFT_TOLERANCE_SEC) {
        try {
          el.currentTime = Math.max(0, expected);
        } catch {
          /* seek raced a metadata reload; drift ticker will correct */
        }
      }
    }
  });
  el.addEventListener('pause', () => {
    setDiag({ state: DIAG_PAUSED });
    // Blocked autoplay pauses the element by itself while the server
    // wants playback: retry a bounded number of times. A pointerdown
    // anywhere (see below) also re-attempts, which is what actually
    // unblocks it once the user interacts with the window.
    if (
      !intentionalPause &&
      listening &&
      desired?.current &&
      desired.status === 'playing' &&
      playRetries < MAX_PLAY_RETRIES
    ) {
      playRetries += 1;
      playAttempt();
    }
  });
  el.addEventListener('waiting', () => setDiag({ state: DIAG_BUFFERING }));
  el.addEventListener('loadedmetadata', () => {
    setDiag({ state: DIAG_READY, ready: true });
    refreshDiagAudio();
  });
  el.addEventListener('ended', () => {
    setDiag({ state: DIAG_ENDED });
    if (loadedItemId) handlers?.onEnded(loadedItemId);
  });
  el.addEventListener('error', () => onStreamError());
  // Any click in the window is a fresh user-activation opportunity for a
  // play() that autoplay policy rejected earlier.
  window.addEventListener(
    'pointerdown',
    () => {
      if (
        listening &&
        desired?.current &&
        desired.status === 'playing' &&
        audio &&
        audio.paused &&
        !intentionalPause
      ) {
        playAttempt();
      }
    },
    true
  );
  audio = el;
  startDriftTickerOnce();
  return el;
}

function onStreamError(): void {
  if (!desired?.current || loadedKey === '') return;
  if (resolveRetries < MAX_STREAM_RETRIES) {
    // Expired/rotated CDN links are the norm; resolve a fresh one.
    resolveRetries += 1;
    urlCache.delete(desired.current.video_id);
    loadedKey = '';
    streamFailed = false;
    void syncDesired();
    return;
  }
  streamFailed = true;
  setDiag({ state: -1, ready: false, error: 1 });
  handlers?.onError(
    tr('Не удалось воспроизвести аудиопоток (ссылка устарела или инстанс недоступен). Автор или администратор может пропустить трек.')
  );
}

function playAttempt(): void {
  if (!audio) return;
  const now = Date.now();
  if (now - lastPlayAttemptAt < 800) return;
  lastPlayAttemptAt = now;
  intentionalPause = false;
  const p = audio.play();
  if (p) {
    p.catch(() => setDiag({ state: DIAG_PAUSED }));
  }
}

function waitForMetadata(el: HTMLAudioElement): Promise<boolean> {
  if (el.readyState >= 1) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (v: boolean) => {
      el.removeEventListener('loadedmetadata', onOk);
      el.removeEventListener('error', onErr);
      resolve(v);
    };
    const onOk = () => done(true);
    const onErr = () => done(false);
    el.addEventListener('loadedmetadata', onOk);
    el.addEventListener('error', onErr);
    window.setTimeout(() => done(el.readyState >= 1), 8000);
  });
}

async function loadCurrent(gen: number): Promise<void> {
  const st = desired;
  const item = st?.current;
  if (!st || !item || !audio) return;
  setDiag({ api: 'загрузка', ready: false, state: DIAG_BUFFERING, error: null });
  let url: string | undefined = urlCache.get(item.video_id);
  try {
    if (!url) {
      const stream = await ipc.ytAudioUrl(item.video_id);
      url = stream.url;
      cacheSet(item.video_id, url);
    }
  } catch (e) {
    if (gen !== resolveGen) return;
    streamFailed = true;
    setDiag({ api: 'ошибка загрузки', ready: false, state: -1, error: 1 });
    handlers?.onError(
      tr('Не удалось получить аудиопоток: {error}', { error: e instanceof Error ? e.message : String(e) })
    );
    return;
  }
  if (gen !== resolveGen) return;
  const el = audio;
  el.src = url;
  el.load();
  const ok = await waitForMetadata(el);
  if (gen !== resolveGen || !ok) {
    if (gen === resolveGen && !ok) setDiag({ state: DIAG_BUFFERING });
    return;
  }
  setDiag({ api: 'готов', ready: true, state: DIAG_READY });
  refreshDiagAudio();
  const expected = Math.max(0, musicExpectedPosition(desired ?? st));
  try {
    if (Math.abs(el.currentTime - expected) > 0.25) el.currentTime = expected;
  } catch {
    /* seek before metadata in some engines throws; playhead is close enough */
  }
  if (listening && desired?.status === 'playing') playAttempt();
}

/** Bring the local player in line with the last applied state/listening. */
async function syncDesired(): Promise<void> {
  const st = desired;
  if (!listening || !st?.current || st.status === 'stopped') {
    intentionalPause = true;
    try {
      audio?.pause();
    } catch {
      /* not created yet */
    }
    return;
  }
  const el = ensureAudio();
  const key = `${st.current.id}:${st.current.video_id}`;
  if (loadedKey !== key) {
    loadedKey = key;
    loadedItemId = st.current.id;
    streamFailed = false;
    resolveRetries = 0;
    playRetries = 0;
    intentionalPause = false;
    const gen = ++resolveGen;
    await loadCurrent(gen);
    return;
  }
  if (streamFailed) return;
  const expected = Math.max(0, musicExpectedPosition(st));
  try {
    if (st.status === 'paused') {
      intentionalPause = true;
      el.pause();
      if (Math.abs(el.currentTime - expected) > 0.5) el.currentTime = expected;
      return;
    }
    // status === 'playing', same stream loaded.
    const drift = Math.abs(el.currentTime - expected);
    if (el.paused) {
      if (drift > DRIFT_TOLERANCE_SEC) el.currentTime = expected;
      playAttempt();
    } else if (drift > DRIFT_TOLERANCE_SEC + 0.5) {
      el.currentTime = expected;
    }
  } catch {
    /* element mid-teardown; the next state broadcast re-syncs */
  }
}

/** Periodic drift correction while playing (same anchor math as the panel). */
let driftTimer: number | undefined;
function startDriftTickerOnce(): void {
  if (driftTimer !== undefined) return;
  driftTimer = window.setInterval(() => {
    if (!audio || !listening) return;
    const st = desired;
    if (!st?.current || st.status !== 'playing') return;
    if (loadedKey !== `${st.current.id}:${st.current.video_id}`) return;
    if (audio.paused) return;
    try {
      const expected = musicExpectedPosition(st);
      if (Math.abs(audio.currentTime - expected) > DRIFT_TOLERANCE_SEC) {
        audio.currentTime = Math.max(0, expected);
      }
    } catch {
      /* element mid-seek */
    }
  }, 2000);
}
