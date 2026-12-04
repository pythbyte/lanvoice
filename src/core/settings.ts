import { writable } from './store';

export interface Settings {
  name: string;
  lastAddr: string;
  hostPort: number;
  micId: string;
  speakerId: string;
  cameraId: string;
  micMode: 'ptt' | 'open';
  pttKey: string;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGain: boolean;
  theme: 'dark' | 'light';
}

const defaults: Settings = {
  name: 'User',
  lastAddr: '',
  hostPort: 7777,
  micId: '',
  speakerId: '',
  cameraId: '',
  micMode: 'open',
  pttKey: 'F8',
  echoCancellation: true,
  noiseSuppression: true,
  autoGain: true,
  theme: 'dark'
};

const KEY = 'lanvoice.settings';

function load(): Settings {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
  } catch {
    return { ...defaults };
  }
}

export const settings = writable<Settings>(load());

settings.subscribe((value) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
  } catch {
    return;
  }
});
