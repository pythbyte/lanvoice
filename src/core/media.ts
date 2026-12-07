import type { ScreenQuality, Settings } from './settings';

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

/** Trigger the camera permission prompt — thereby unlocking real device
 * ids/labels in enumerateDevices() — without keeping the camera open. */
export async function requestCameraPermission(): Promise<void> {
  const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
  stopStream(stream);
}

/** Mic counterpart of requestCameraPermission: prompt once, then release. */
export async function requestMicPermission(): Promise<void> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  stopStream(stream);
}

function screenConstraints(q: ScreenQuality): MediaTrackConstraints {
  const video: MediaTrackConstraints = { frameRate: { ideal: q.fps, max: q.fps } };
  if (q.height > 0) video.height = { ideal: q.height, max: q.height };
  return video;
}

export function acquireScreen(q: ScreenQuality, withAudio = true): Promise<MediaStream> {
  const build = (audio: boolean) =>
    ({
      video: screenConstraints(q),
      audio: audio ? { restrictOwnAudio: true } : false,
      systemAudio: 'include'
    }) as DisplayMediaStreamOptions;
  return navigator.mediaDevices.getDisplayMedia(build(withAudio)).catch(async (e) => {
    // System audio is best-effort: some sources/browsers reject the audio
    // constraint outright. Fall back to video-only rather than failing the
    // share — except for NotAllowedError (user cancelled the picker),
    // where retrying would just reopen it in their face.
    if (!withAudio || (e instanceof DOMException && e.name === 'NotAllowedError')) throw e;
    return navigator.mediaDevices.getDisplayMedia(build(false));
  });
}

export function isOwnAudioRestricted(track: MediaStreamTrack | null): boolean {
  if (!track) return false;
  const settings = track.getSettings() as MediaTrackSettings & { restrictOwnAudio?: boolean };
  return settings.restrictOwnAudio === true;
}

export async function applyScreenQuality(track: MediaStreamTrack, q: ScreenQuality): Promise<void> {
  track.contentHint = q.hint === 'detail' ? 'detail' : 'motion';
  try {
    await track.applyConstraints(screenConstraints(q));
  } catch {
    return;
  }
}

/** Square crop over the source bitmap: zoom 1 shows the whole
 * min(width, height) square; offsets (source pixels from the image centre)
 * are clamped so the visible square always stays inside the bitmap. */
export interface AvatarCrop {
  zoom: number;
  offsetX: number;
  offsetY: number;
}

export async function loadAvatarBitmap(file: File): Promise<ImageBitmap> {
  return createImageBitmap(file);
}

export function encodeAvatarCrop(bitmap: ImageBitmap, crop: AvatarCrop): string {
  const size = 128;
  const zoom = Math.max(1, crop.zoom);
  const side = Math.min(bitmap.width, bitmap.height) / zoom;
  const half = side / 2;
  const clampCenter = (center: number, extent: number): number =>
    Math.min(Math.max(center, half), extent - half);
  const centerX = clampCenter(bitmap.width / 2 + crop.offsetX, bitmap.width);
  const centerY = clampCenter(bitmap.height / 2 + crop.offsetY, bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas недоступен');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, centerX - half, centerY - half, side, side, 0, 0, size, size);
  for (const quality of [0.85, 0.7, 0.5, 0.35]) {
    let data = canvas.toDataURL('image/webp', quality);
    if (!data.startsWith('data:image/webp')) data = canvas.toDataURL('image/jpeg', quality);
    if (data.length <= 55_000) return data;
  }
  throw new Error('Изображение слишком сложное, выберите другое');
}

/** Center-crop shorthand (zoom 1, no offset) kept for one-shot callers. */
export async function prepareAvatar(file: File): Promise<string> {
  const bitmap = await loadAvatarBitmap(file);
  try {
    return encodeAvatarCrop(bitmap, { zoom: 1, offsetX: 0, offsetY: 0 });
  } finally {
    bitmap.close();
  }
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
