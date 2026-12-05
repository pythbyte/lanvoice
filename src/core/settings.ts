import { isThemeId, type ThemeId } from '../theme/themes';
import { writable } from './store';

export type MicMode = 'ptt' | 'open' | 'voice';
export type QualityPreset = 'low' | 'medium' | 'high' | 'ultra' | 'custom';
export type StreamHint = 'motion' | 'detail';

export interface RecentServer {
  addr: string;
  name: string;
  passwordProtected: boolean;
  lastSeen: number;
}

export interface Settings {
  name: string;
  avatar: string | null;
  about: string;
  color: string;
  lastAddr: string;
  hostPort: number;
  micId: string;
  speakerId: string;
  cameraId: string;
  micMode: MicMode;
  pttKey: string;
  muteKey: string;
  deafenKey: string;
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
  recentServers: RecentServer[];
}

export interface ScreenQuality {
  height: number;
  fps: number;
  bitrate: number;
  hint: StreamHint;
}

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
  color: '',
  lastAddr: '',
  hostPort: 7777,
  micId: '',
  speakerId: '',
  cameraId: '',
  micMode: 'open',
  pttKey: 'F8',
  muteKey: '',
  deafenKey: '',
  voiceThresholdDb: -45,
  voiceHoldMs: 400,
  micGain: 1,
  echoCancellation: true,
  noiseSuppression: true,
  autoGain: true,
  theme: 'dark',
  screenPreset: 'high',
  screenHeight: 1080,
  screenFps: 30,
  screenBitrate: 6000,
  screenHint: 'motion',
  screenAudio: true,
  serverName: '',
  recentServers: []
};

const KEY = 'lanvoice.settings';

function parseRecentServers(raw: unknown): RecentServer[] {
  if (!Array.isArray(raw)) return [];
  const out: RecentServer[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const addr = typeof r.addr === 'string' ? r.addr.trim() : '';
    if (!addr || addr.length > 64 || /[\s/\\]/.test(addr)) continue;
    if (out.some((s) => s.addr === addr)) continue;
    out.push({
      addr,
      name: typeof r.name === 'string' ? r.name.trim().slice(0, 48) : '',
      passwordProtected: r.passwordProtected === true,
      lastSeen:
        typeof r.lastSeen === 'number' && Number.isFinite(r.lastSeen) ? r.lastSeen : 0
    });
    if (out.length >= 8) break;
  }
  return out;
}

export function rememberServer(list: RecentServer[], server: RecentServer): RecentServer[] {
  return [server, ...list.filter((s) => s.addr !== server.addr)].slice(0, 8);
}

export function forgetServer(list: RecentServer[], addr: string): RecentServer[] {
  return list.filter((s) => s.addr !== addr);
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
    const merged: Settings = {
      name: str('name'),
      avatar:
        typeof raw.avatar === 'string' && raw.avatar.length <= 262_144 ? raw.avatar : null,
      about: str('about'),
      color: str('color'),
      lastAddr: str('lastAddr'),
      hostPort: Math.round(num('hostPort', 1, 65_535)),
      micId: str('micId'),
      speakerId: str('speakerId'),
      cameraId: str('cameraId'),
      micMode: (['ptt', 'open', 'voice'] as const).includes(raw.micMode as MicMode)
        ? (raw.micMode as MicMode)
        : defaults.micMode,
      pttKey: str('pttKey'),
      muteKey: str('muteKey'),
      deafenKey: str('deafenKey'),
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
      recentServers: parseRecentServers(raw.recentServers)
    };
    return merged;
  } catch {
    return { ...defaults };
  }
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

/** Adaptive quality levels above the user's chosen preset: each level
 * cuts bitrate/fps first, then resolution. Level 0 is the preset itself. */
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
