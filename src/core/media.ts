import type { Settings } from './settings';

export interface Devices {
  mics: MediaDeviceInfo[];
  speakers: MediaDeviceInfo[];
  cameras: MediaDeviceInfo[];
}

function exact(id: string): { exact: string } | undefined {
  return id ? { exact: id } : undefined;
}

export async function acquireMic(s: Settings): Promise<MediaStream> {
  const build = (deviceId: string) => ({
    audio: {
      deviceId: exact(deviceId),
      echoCancellation: s.echoCancellation,
      noiseSuppression: s.noiseSuppression,
      autoGainControl: s.autoGain,
      channelCount: 1
    },
    video: false
  });
  // No silent fallback to a different microphone: if the selected device is
  // gone, fail loudly so the user can pick another one in Settings.
  try {
    return await navigator.mediaDevices.getUserMedia(build(s.micId));
  } catch (e) {
    if (e instanceof DOMException && e.name === 'OverconstrainedError') {
      throw new DOMException('Выбранный микрофон недоступен', 'OverconstrainedError');
    }
    throw e;
  }
}

export async function acquireCamera(s: Settings): Promise<MediaStream> {
  const build = (deviceId: string) => ({
    video: {
      deviceId: exact(deviceId),
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 }
    },
    audio: false
  });
  // Same as for the microphone: never silently switch cameras.
  try {
    return await navigator.mediaDevices.getUserMedia(build(s.cameraId));
  } catch (e) {
    if (e instanceof DOMException && e.name === 'OverconstrainedError') {
      throw new DOMException('Выбранная камера недоступна', 'OverconstrainedError');
    }
    throw e;
  }
}

export function acquireScreen(): Promise<MediaStream> {
  return navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: 30 } },
    audio: true
  });
}

export async function listDevices(): Promise<Devices> {
  const all = await navigator.mediaDevices.enumerateDevices();
  return {
    mics: all.filter((d) => d.kind === 'audioinput'),
    speakers: all.filter((d) => d.kind === 'audiooutput'),
    cameras: all.filter((d) => d.kind === 'videoinput')
  };
}

export function stopStream(stream: MediaStream | null): void {
  stream?.getTracks().forEach((t) => t.stop());
}

export function errorText(e: unknown): string {
  if (e instanceof DOMException) return `${e.name}: ${e.message}`;
  if (e instanceof Error) return e.message;
  return String(e);
}
