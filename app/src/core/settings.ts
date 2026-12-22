import { safeRoomIcon } from './roomIcon';
import { ipc } from './ipc';
import { clearAllHistory } from './history';
import { safeAvatar, safeFontFamily } from './safe';
import { isThemeId, type ThemeId } from '../theme/themes';
import { writable } from './store';
import { debugKeyPresent } from './debug';
import { DEFAULT_LOCALE, detectLocale, isLocale, setLocale, type Locale } from './i18n';

export type MicMode = 'ptt' | 'voice';
export type QualityPreset = 'low' | 'medium' | 'high' | 'ultra' | 'custom';
export type StreamHint = 'motion' | 'detail';
export type OverlayPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

export interface Settings {
  language: Locale;
  name: string;
  avatar: string | null;
  about: string;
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
  roomIcon: string;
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
  /** Post-first-join appearance sheet already shown/dismissed. */
  themePromptSeen: boolean;
  /** Developer mode: reveals diagnostics buttons (connect screen, invite
   * dialog) and the debug actions in Settings -> Profile (rerun first-run
   * wizard, full profile reset). Off by default, and inert unless a
   * `debug.key` file sits next to the executable (see core/debug.ts) —
   * both conditions are required. */
  developerMode: boolean;
  /** Experimental features gate (only reachable with developerMode on):
   * currently the YouTube shared-music player and the custom UI font
   * (`uiFont` below). Hidden UI and engine stay inert while this (or
   * developerMode) is off. */
  experimentalFeatures: boolean;
  /** Custom interface font family from the Windows font picker
   * (Settings -> Оформление, experimental only). '' = the theme's
   * default font stack. Sanitized by `safeFontFamily` on load. */
  uiFont: string;
  /** Optional user-configured TURN server for relaying connections where
   * direct ICE paths cannot exist (CGNAT/symmetric NAT). Empty = no relay:
   * only direct STUN/host candidates are used (see getIceServers in rtc.ts). */
  turnUrl: string;
  turnUsername: string;
  turnPassword: string;
  /** Local-network-only mode: no STUN/TURN servers, no signaling server,
   * no online room codes. Nothing leaves the LAN/VPN the user is on. */
  localNetworkOnly: boolean;
  /** Participants overlay: a separate always-on-top transparent window
   * (avatars + status of the current channel) shown over other apps,
   * including borderless-fullscreen games. Avatar/status only — a live
   * <video> MediaStream cannot cross into the second WebView. */
  overlayEnabled: boolean;
  overlayPosition: OverlayPosition;
  /** True (default): mouse events pass through the overlay into the game;
   * false: the overlay is interactive (draggable by its handle). */
  overlayClickThrough: boolean;
  /** True: the overlay window is shown whenever it is enabled and the
   * user is in a room/channel. False (default): in click-through mode
   * it only appears while someone speaks (plus a short hold after the
   * last voice activity); interactive mode always shows regardless. */
  overlayAlwaysVisible: boolean;
  /** Overlay background/card opacity, 0.4..1. */
  overlayOpacity: number;
  /** Folder incoming files are saved into; '' = default
   * (system Downloads/LanVoice — see the Rust `download_dir` in files.rs).
   * Synced to the Rust side (set_download_dir) on init and on change. */
  downloadDir: string;
  /** Local volume (0..100) of the shared music player; independent of the
   * voice/screen volumes in the audio engine. */
  musicVolume: number;
}

export const DEFAULT_SIGNALING_URL = 'wss://lanvoice-signaling.fly.dev/signal';

export interface ScreenQuality {
  height: number;
  fps: number;
  bitrate: number;
  hint: StreamHint;
}

/** Quality presets pick resolution/fps only. The upload bitrate is a
 * standalone setting (`screenBitrate`, split evenly between viewers by
 * RtcManager — not a per-viewer rate) and is never part of a preset. */
export const screenPresets: Record<
  Exclude<QualityPreset, 'custom'>,
  { label: string; height: number; fps: number }
> = {
  low: { label: 'Низкое', height: 480, fps: 15 },
  medium: { label: 'Среднее', height: 720, fps: 30 },
  high: { label: 'Высокое', height: 1080, fps: 30 },
  ultra: { label: 'Максимальное', height: 1080, fps: 60 }
};

const defaults: Settings = {
  language: DEFAULT_LOCALE,
  name: 'User',
  avatar: null,
  about: '',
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
  theme: 'dark',
  screenPreset: 'high',
  screenHeight: 1080,
  screenFps: 30,
  screenBitrate: 6000,
  screenHint: 'motion',
  screenAudio: true,
  serverName: '',
  roomIcon: '',
  soundsEnabled: true,
  soundVolume: 0.6,
  uiScale: 0.95,
  onboardingDone: false,
  themePromptSeen: false,
  developerMode: false,
  experimentalFeatures: false,
  uiFont: '',
  turnUrl: '',
  turnUsername: '',
  turnPassword: '',
  localNetworkOnly: false,
  overlayEnabled: false,
  overlayPosition: 'top-left',
  overlayClickThrough: true,
  overlayAlwaysVisible: false,
  overlayOpacity: 0.92,
  downloadDir: '',
  musicVolume: 80,
  // Placeholder: load() always replaces it with a generated/persisted id.
  clientId: ''
};

const KEY = 'lanvoice.settings';

function makeClientId(): string {
  return crypto.randomUUID();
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
      language: isLocale(raw.language) ? raw.language : migrated ? DEFAULT_LOCALE : detectLocale(),
      name: str('name'),
      avatar: safeAvatar(raw.avatar),
      about: str('about'),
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
      // Removed themes migrate by scheme (renew -> dark, renew-light -> light)
      // instead of dropping everyone onto the default.
      theme: isThemeId(raw.theme)
        ? raw.theme
        : raw.theme === 'renew-light'
          ? 'light'
          : defaults.theme,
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
      roomIcon: safeRoomIcon(raw.roomIcon),
      serverName: str('serverName').trim().slice(0, 48),
      soundsEnabled: bool('soundsEnabled'),
      soundVolume: num('soundVolume', 0, 1),
      uiScale: Math.round(num('uiScale', 0.75, 1.25) * 20) / 20,
      onboardingDone: typeof raw.onboardingDone === 'boolean' ? raw.onboardingDone : migrated,
      clientId: validClientId(raw.clientId) ? raw.clientId : makeClientId(),
      themePromptSeen:
        typeof raw.themePromptSeen === 'boolean' ? raw.themePromptSeen : migrated,
      developerMode: bool('developerMode'),
      experimentalFeatures: bool('experimentalFeatures'),
      uiFont: safeFontFamily(raw.uiFont),
      turnUrl: str('turnUrl').trim(),
      turnUsername: str('turnUsername'),
      turnPassword: str('turnPassword'),
      localNetworkOnly: bool('localNetworkOnly'),
      overlayEnabled: bool('overlayEnabled'),
      overlayPosition: (['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const).includes(
        raw.overlayPosition as OverlayPosition
      )
        ? (raw.overlayPosition as OverlayPosition)
        : defaults.overlayPosition,
      overlayClickThrough: bool('overlayClickThrough'),
      overlayAlwaysVisible: bool('overlayAlwaysVisible'),
      overlayOpacity: num('overlayOpacity', 0.4, 1),
      downloadDir: str('downloadDir').trim().slice(0, 1024),
      musicVolume: Math.round(num('musicVolume', 0, 100))
    };
    return merged;
  } catch {
    return { ...defaults, clientId: makeClientId() };
  }
}

/** Developer mode is effective only with the debug key present next to
 * the executable: without `debug.key` every debug surface (and the
 * experimental features below) stays hidden even if the stored setting
 * is on (the stored value itself is left untouched). */
export function developerModeEnabled(s: Settings): boolean {
  return s.developerMode && debugKeyPresent.get();
}

/** Experimental features are available only inside effective developer
 * mode: turning developer mode off hides them again even if the flag was
 * previously enabled (the stored value itself is left untouched). */
export function experimentalFeaturesEnabled(s: Settings): boolean {
  return developerModeEnabled(s) && s.experimentalFeatures;
}

/** The custom UI font to actually apply: the picked family while the
 * experimental gate is on, otherwise null (theme default `--font`).
 * The stored pick itself is left untouched when the gate closes, so
 * re-enabling experimental features restores it. */
export function effectiveUiFont(s: Settings): string | null {
  return experimentalFeaturesEnabled(s) && s.uiFont ? s.uiFont : null;
}

export function resolveScreenQuality(s: Settings): ScreenQuality {
  // Bitrate is standalone: presets (and custom) pick resolution/fps only,
  // the rate always comes from `screenBitrate`.
  if (s.screenPreset === 'custom') {
    return {
      height: s.screenHeight,
      fps: s.screenFps,
      bitrate: s.screenBitrate * 1000,
      hint: s.screenHint
    };
  }
  const p = screenPresets[s.screenPreset] ?? screenPresets.high;
  return { height: p.height, fps: p.fps, bitrate: s.screenBitrate * 1000, hint: s.screenHint };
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
  setLocale(value.language);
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
 * on disk are removed too. */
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
  void Promise.allSettled([clearAllHistory(), ipc.clearImageCache(), ipc.setRtcPortRange(null)]).then(() =>
    window.location.reload()
  );
}
