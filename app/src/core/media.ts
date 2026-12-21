import type { ScreenQuality, Settings } from './settings';
import { tr, trMessage } from './i18n';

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
      throw new DOMException(tr('Выбранный микрофон недоступен'), 'OverconstrainedError');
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
      throw new DOMException(tr('Выбранная камера недоступна'), 'OverconstrainedError');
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
  if (!ctx) throw new Error(tr('Canvas недоступен'));
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, centerX - half, centerY - half, side, side, 0, 0, size, size);
  for (const quality of [0.85, 0.7, 0.5, 0.35]) {
    let data = canvas.toDataURL('image/webp', quality);
    if (!data.startsWith('data:image/webp')) data = canvas.toDataURL('image/jpeg', quality);
    if (data.length <= 55_000) return data;
  }
  throw new Error(tr('Изображение слишком сложное, выберите другое'));
}

/** Sniff an avatar candidate file's header (first chunk only — no
 * full decode): whether it is animated, and its canvas size when the
 * format declares it up front (GIF logical screen, WebP VP8X). Used
 * to route animated files around the canvas re-encode (which would
 * flatten them to the first frame) and to reject oversized canvases
 * before decoding anything. */
export async function sniffAvatarAnimation(
  file: File
): Promise<{ animated: boolean; width?: number; height?: number }> {
  const none = { animated: false };
  if (file.type !== 'image/gif' && file.type !== 'image/webp') return none;
  const bytes = new Uint8Array(
    await file.slice(0, 65_536).arrayBuffer().catch(() => new ArrayBuffer(0))
  );
  const ascii = (at: number, len: number): string =>
    String.fromCharCode(...bytes.subarray(at, at + len));
  if (file.type === 'image/gif') {
    if (bytes.length < 10 || ascii(0, 6) !== 'GIF87a' && ascii(0, 6) !== 'GIF89a') return none;
    const width = bytes[6] | (bytes[7] << 8);
    const height = bytes[8] | (bytes[9] << 8);
    // A looping GIF carries the NETSCAPE2.0 application extension;
    // that marker is the standard "this one animates" signal.
    let animated = false;
    const marker = 'NETSCAPE2.0';
    outer: for (let i = 0; i + marker.length <= bytes.length; i++) {
      for (let j = 0; j < marker.length; j++) {
        if (bytes[i + j] !== marker.charCodeAt(j)) continue outer;
      }
      animated = true;
      break;
    }
    return { animated, width, height };
  }
  // WebP: walk RIFF chunks looking for ANIM (only animated files have
  // it) and VP8X (declares the canvas size).
  if (bytes.length < 12 || ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WEBP') return none;
  let animated = false;
  let width: number | undefined;
  let height: number | undefined;
  for (let off = 12; off + 8 <= bytes.length; ) {
    const fourcc = ascii(off, 4);
    const size = (bytes[off + 4] | (bytes[off + 5] << 8) | (bytes[off + 6] << 16) | (bytes[off + 7] << 24)) >>> 0;
    const dataAt = off + 8;
    if (fourcc === 'ANIM') animated = true;
    if (fourcc === 'VP8X' && dataAt + 10 <= bytes.length) {
      width = (bytes[dataAt + 4] | (bytes[dataAt + 5] << 8) | (bytes[dataAt + 6] << 16)) + 1;
      height = (bytes[dataAt + 7] | (bytes[dataAt + 8] << 8) | (bytes[dataAt + 9] << 16)) + 1;
    }
    if (fourcc !== 'VP8X' && fourcc !== 'ANIM' && width !== undefined) break;
    off = dataAt + size + (size % 2);
  }
  return { animated, width, height };
}

/** Whether this file should bypass the static canvas encode because
 * re-encoding it would destroy its animation. */
export async function isAnimatedAvatarFile(file: File): Promise<boolean> {
  return (await sniffAvatarAnimation(file)).animated;
}

/** Take an animated GIF/WebP avatar as-is (no crop/resize in the
 * browser: canvas re-encode flattens animation, and there is no
 * built-in animated encoder). The file must already fit avatar
 * limits: canvas up to 1024×1024 (checked from the header where
 * possible, before decoding) and the resulting data-URL within the
 * same 55K budget the static encoder targets (room server accepts
 * up to 60K). Display-side, <img> centre-crops via object-fit, like
 * every other avatar. */
export async function encodeAnimatedAvatar(file: File): Promise<string> {
  const sniffed = await sniffAvatarAnimation(file);
  const checkDims = (width: number, height: number): void => {
    if (width > 1024 || height > 1024) {
      throw new Error(tr('Анимированная аватарка слишком большая (максимум 1024×1024) — обрежьте файл заранее'));
    }
    if (width < 16 || height < 16) {
      throw new Error(tr('Анимированная аватарка слишком маленькая (минимум 16×16)'));
    }
  };
  if (sniffed.width !== undefined && sniffed.height !== undefined) {
    checkDims(sniffed.width, sniffed.height);
  }
  if (file.size > 41_500) {
    // 55_000 data-URL chars ≈ 41.2K raw bytes; reject before decoding
    // or reading the whole file into a data-URL.
    throw new Error(tr('Анимированный файл слишком большой для аватарки (нужен GIF/WebP до ~40 КБ) — сожмите его заранее'));
  }
  // Dimensions not declared in the header (or to prove the file
  // actually decodes): one bitmap decode, first frame only.
  const bitmap = await loadAvatarBitmap(file);
  try {
    checkDims(bitmap.width, bitmap.height);
  } finally {
    bitmap.close();
  }
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(new Error(tr('Не удалось прочитать файл')));
    reader.readAsDataURL(file);
  });
  if (data.length > 55_000) {
    throw new Error(tr('Анимированный файл слишком большой для аватарки (нужен GIF/WebP до ~40 КБ) — сожмите его заранее'));
  }
  return data;
}

/** Center-crop shorthand (zoom 1, no offset) kept for one-shot callers. */
export async function prepareAvatar(file: File): Promise<string> {
  if (await isAnimatedAvatarFile(file)) return encodeAnimatedAvatar(file);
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
  if (e instanceof Error) return trMessage(e.message);
  return trMessage(String(e));
}
