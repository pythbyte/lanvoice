import { isThemeId, type ThemeId } from '../theme/themes';
import { writable } from './store';

export type MicMode = 'ptt' | 'open' | 'voice';
export type QualityPreset = 'low' | 'medium' | 'high' | 'ultra' | 'custom';
export type StreamHint = 'motion' | 'detail';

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
  screenHint: 'motion'
};

const KEY = 'lanvoice.settings';

function load(): Settings {
  try {
    const merged = { ...defaults, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') } as Settings;
    if (!isThemeId(merged.theme)) merged.theme = defaults.theme;
    if (!['ptt', 'open', 'voice'].includes(merged.micMode)) merged.micMode = defaults.micMode;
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

export const settings = writable<Settings>(load());

settings.subscribe((value) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
  } catch {
    return;
  }
});
