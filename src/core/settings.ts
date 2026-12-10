import { isThemeId, type ThemeId } from '../theme/themes';
import { writable } from './store';

export type MicMode = 'ptt' | 'voice';
export type QualityPreset = 'low' | 'medium' | 'high' | 'ultra' | 'custom';
export type StreamHint = 'motion' | 'detail';
export type OverlayPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export interface Settings {
  name: string;
  avatar: string | null;
  about: string;
  lastAddr: string;
  hostPort: number;
  micId: string;
  speakerId: string;
  cameraId: string;
  micMode: MicMode;
  pttKey: string;
  muteKey: string;
  deafenKey: string;
  /** Global hotkey toggling the participants overlay on/off (same format
   * as the other key fields: capture output like `Control+Alt+KeyO`, or
   * a mouse combo; '' = unassigned). */
  overlayKey: string;
  voiceThresholdDb: number;
  voiceHoldMs: number;
  micGain: number;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGain: boolean;
  theme: ThemeId;
  screenPreset: QualityPreset;
  screenHeight: number;
  screenFps: number;
  screenBitrate: number;
  screenHint: StreamHint;
  /** Capture system audio with the screen share (falls back to video-only
   * when the source/OS offers no audio). */
  screenAudio: boolean;
  /** Name given to a room this client hosts (shown to scanners). */
  serverName: string;
  soundsEnabled: boolean;
  /** 0..1 UI sound volume. */
  soundVolume: number;
  /** Interface scale factor (CSS zoom), 0.75..1.25 in 5% steps. */
  uiScale: number;
  /** First-run setup (profile + devices) completed. */
  onboardingDone: boolean;
  /** Stable client-generated identity, sent to the server in Hello/profile
   * so chat history can recognise this client's author (and show their
   * avatar) across sessions, unlike the per-connection session id. */
  clientId: string;
  /** Global account user_id issued by the signaling server at
   * registration/login (empty = guest mode, identity falls back to
   * clientId). This is the cross-device stable identity: it is what
   * peers/history/stage keying sees when logged in (see stableIdentity). */
  accountUserId: string;
  /** Account username as registered ('' in guest mode). */
  accountUsername: string;
  /** Account email as registered ('' in guest mode). */
  accountEmail: string;
  /** Post-first-join appearance sheet already shown/dismissed. */
  themePromptSeen: boolean;
  /** Developer mode: reveals diagnostics buttons (connect screen, invite
   * dialog) and the debug actions in Settings -> Profile (rerun first-run
   * wizard, full profile reset). Off by default; everything debug stays
   * hidden until the user enables it in Settings. */
  developerMode: boolean;
  /** Optional user-configured TURN server for relaying connections where
   * direct ICE paths cannot exist (CGNAT/symmetric NAT). Empty = no relay:
   * only direct STUN/host candidates are used (see getIceServers in rtc.ts). */
  turnUrl: string;
  turnUsername: string;
  turnPassword: string;
  /** Participants overlay: a separate always-on-top transparent window
   * (avatars + status of the current channel) shown over other apps,
   * including borderless-fullscreen games. Avatar/status only — a live
   * <video> MediaStream cannot cross into the second WebView. */
  overlayEnabled: boolean;
  overlayPosition: OverlayPosition;
  /** True (default): mouse events pass through the overlay into the game;
   * false: the overlay is interactive (draggable by its handle). */
  overlayClickThrough: boolean;
  /** Overlay background/card opacity, 0.4..1. */
  overlayOpacity: number;
}

export const DEFAULT_SIGNALING_URL = 'wss://lanvoice.run.place/signal';

export interface ScreenQuality {
  height: number;
  fps: number;
  bitrate: number;
  hint: StreamHint;
}

/** `bitrate` here is the TOTAL upload budget for the screen share,
 * split evenly between viewers by RtcManager — not a per-viewer rate. */
export const screenPresets: Record<
  Exclude<QualityPreset, 'custom'>,
  { label: string; height: number; fps: number; bitrate: number }
> = {
  low: { label: 'Низкое', height: 480, fps: 15, bitrate: 1200 },
  medium: { label: 'Среднее', height: 720, fps: 30, bitrate: 3000 },
  high: { label: 'Высокое', height: 1080, fps: 30, bitrate: 6000 },
  ultra: { label: 'Максимальное', height: 1080, fps: 60, bitrate: 12000 }
};

const defaults: Settings = {
  name: 'User',
  avatar: null,
  about: '',
  lastAddr: '',
  hostPort: 7777,
  micId: '',
  speakerId: '',
  cameraId: '',
  micMode: 'voice',
  pttKey: 'F8',
  muteKey: '',
  deafenKey: '',
  // Ctrl+Alt+O: a three-key combo that is very unlikely to be pressed by
  // accident in a game or taken by another app. Reassignable/clearable in
  // Settings -> Клавиши like the other hotkeys.
  overlayKey: 'Control+Alt+KeyO',
  voiceThresholdDb: -45,
  voiceHoldMs: 400,
  micGain: 1,
  echoCancellation: false,
  noiseSuppression: true,
  autoGain: false,
  theme: 'light',
  screenPreset: 'high',
  screenHeight: 1080,
  screenFps: 30,
  screenBitrate: 6000,
  screenHint: 'motion',
  screenAudio: true,
  serverName: '',
  soundsEnabled: true,
  soundVolume: 0.6,
  uiScale: 0.95,
  onboardingDone: false,
  themePromptSeen: false,
  developerMode: false,
  turnUrl: '',
  turnUsername: '',
  turnPassword: '',
  overlayEnabled: false,
  overlayPosition: 'top-left',
  overlayClickThrough: true,
  overlayOpacity: 0.92,
  // Placeholder: load() always replaces it with a generated/persisted id.
  clientId: '',
  accountUserId: '',
  accountUsername: '',
  accountEmail: ''
};

const KEY = 'lanvoice.settings';

function makeClientId(): string {
  const c = globalThis.crypto;
  if (c && 'randomUUID' in c && typeof c.randomUUID === 'function') return c.randomUUID();
  const part = () => Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0');
  return `c-${Date.now().toString(36)}-${part()}${part()}`;
}

function validClientId(v: unknown): v is string {
  return typeof v === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(v);
}

function load(): Settings {
  try {
    const raw = (JSON.parse(localStorage.getItem(KEY) ?? '{}') ?? {}) as Record<string, unknown>;
    const str = (k: keyof Settings): string =>
      typeof raw[k] === 'string' ? (raw[k] as string) : (defaults[k] as string);
    const num = (k: keyof Settings, min: number, max: number): number => {
      const v = raw[k];
      return typeof v === 'number' && Number.isFinite(v)
        ? Math.min(max, Math.max(min, v))
        : (defaults[k] as number);
    };
    const bool = (k: keyof Settings): boolean =>
      typeof raw[k] === 'boolean' ? (raw[k] as boolean) : (defaults[k] as boolean);
    // Existing users (settings saved before onboarding existed) skip the
    // first-run flow entirely; only a truly fresh profile sees it.
    const migrated = Object.keys(raw).length > 0;
    const merged: Settings = {
      name: str('name'),
      avatar:
        typeof raw.avatar === 'string' && raw.avatar.length <= 262_144 ? raw.avatar : null,
      about: str('about'),
      lastAddr: str('lastAddr'),
      hostPort: Math.round(num('hostPort', 1, 65_535)),
      micId: str('micId'),
      speakerId: str('speakerId'),
      cameraId: str('cameraId'),
      micMode: (['ptt', 'voice'] as const).includes(raw.micMode as MicMode)
        ? (raw.micMode as MicMode)
        : defaults.micMode,
      pttKey: str('pttKey'),
      muteKey: str('muteKey'),
      deafenKey: str('deafenKey'),
      overlayKey: str('overlayKey'),
      voiceThresholdDb: num('voiceThresholdDb', -80, 0),
      voiceHoldMs: num('voiceHoldMs', 0, 5_000),
      micGain: num('micGain', 0, 4),
      echoCancellation: bool('echoCancellation'),
      noiseSuppression: bool('noiseSuppression'),
      autoGain: bool('autoGain'),
      theme: isThemeId(raw.theme) ? raw.theme : defaults.theme,
      screenPreset: (['low', 'medium', 'high', 'ultra', 'custom'] as const).includes(
        raw.screenPreset as QualityPreset
      )
        ? (raw.screenPreset as QualityPreset)
        : defaults.screenPreset,
      screenHeight: Math.round(num('screenHeight', 144, 4320)),
      screenFps: Math.round(num('screenFps', 1, 240)),
      screenBitrate: Math.round(num('screenBitrate', 100, 200_000)),
      screenHint: raw.screenHint === 'detail' ? 'detail' : defaults.screenHint,
      screenAudio: bool('screenAudio'),
      serverName: str('serverName').trim().slice(0, 48),
      soundsEnabled: bool('soundsEnabled'),
      soundVolume: num('soundVolume', 0, 1),
      uiScale: Math.round(num('uiScale', 0.75, 1.25) * 20) / 20,
      onboardingDone: typeof raw.onboardingDone === 'boolean' ? raw.onboardingDone : migrated,
      clientId: validClientId(raw.clientId) ? raw.clientId : makeClientId(),
      accountUserId: validClientId(raw.accountUserId) ? raw.accountUserId : '',
      accountUsername: str('accountUsername').trim().slice(0, 32),
      accountEmail: str('accountEmail').trim().slice(0, 254),
      themePromptSeen:
        typeof raw.themePromptSeen === 'boolean' ? raw.themePromptSeen : migrated,
      developerMode: bool('developerMode'),
      turnUrl: str('turnUrl').trim(),
      turnUsername: str('turnUsername'),
      turnPassword: str('turnPassword'),
      overlayEnabled: bool('overlayEnabled'),
      overlayPosition: (['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const).includes(
        raw.overlayPosition as OverlayPosition
      )
        ? (raw.overlayPosition as OverlayPosition)
        : defaults.overlayPosition,
      overlayClickThrough: bool('overlayClickThrough'),
      overlayOpacity: num('overlayOpacity', 0.4, 1)
    };
    return merged;
  } catch {
    return { ...defaults, clientId: makeClientId() };
  }
}

/** Stable wire identity of this client: the global account user_id when
 * logged in, otherwise the legacy local clientId. Sent as `client_id`
 * in Hello/profile, so history author keys and stage window keys are
 * the user_id across devices/rooms for logged-in peers and unchanged
 * for guests. */
export function stableIdentity(s: Settings): string {
  return s.accountUserId || s.clientId;
}

export function resolveScreenQuality(s: Settings): ScreenQuality {
  if (s.screenPreset === 'custom') {
    return {
      height: s.screenHeight,
      fps: s.screenFps,
      bitrate: s.screenBitrate * 1000,
      hint: s.screenHint
    };
  }
  const p = screenPresets[s.screenPreset] ?? screenPresets.high;
  return { height: p.height, fps: p.fps, bitrate: p.bitrate * 1000, hint: s.screenHint };
}

/** Adaptive quality levels, applied per viewer in rtc.ts on top of that
 * viewer's share of the total budget: each level cuts bitrate/fps first,
 * then resolution. Level 0 is the unmodified share. */
export const ADAPT_MAX_LEVEL = 3;

export function adaptScreenQuality(q: ScreenQuality, level: number): ScreenQuality {
  const even = (h: number) => Math.max(144, Math.floor(h / 2) * 2);
  switch (Math.min(ADAPT_MAX_LEVEL, Math.max(0, Math.round(level)))) {
    case 1:
      return { ...q, bitrate: Math.round(q.bitrate * 0.5), fps: Math.min(q.fps, 30) };
    case 2:
      return {
        ...q,
        height: q.height > 0 ? even(q.height * (2 / 3)) : q.height,
        bitrate: Math.round(q.bitrate * 0.3),
        fps: Math.min(q.fps, 20)
      };
    case 3:
      return {
        ...q,
        height: q.height > 0 ? even(Math.min(q.height, 480)) : q.height,
        bitrate: Math.round(q.bitrate * 0.15),
        fps: Math.min(q.fps, 10)
      };
    default:
      return q;
  }
}

const CAMERA_ADAPT_FACTORS = [1, 0.6, 0.35, 0.2];

export function adaptCameraBitrate(bitrate: number, level: number): number {
  const i = Math.min(CAMERA_ADAPT_FACTORS.length - 1, Math.max(0, Math.round(level)));
  return Math.round(bitrate * CAMERA_ADAPT_FACTORS[i]);
}

export const settings = writable<Settings>(load());

settings.subscribe((value) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
  } catch {
    return;
  }
});

/** Full reset: forget every persisted `lanvoice.*` localStorage entry
 * (settings, chat history index/entries, author cache) and reload the
 * app. load() then falls back to defaults with onboardingDone=false, so
 * the next start behaves like a fresh first launch (wizard, theme
 * prompt, generated client id, empty history). Cached chat-image files
 * on disk become orphaned but unreachable. */
export function resetAppToFirstRun(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('lanvoice.')) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    // Storage unavailable: nothing sensible to fall back to but reload.
  }
  window.location.reload();
}
