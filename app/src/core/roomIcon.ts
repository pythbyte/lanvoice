import { tr } from './i18n';

// Colored variants of the app icon (geometry measured from
// src-tauri/icons/icon.png: bars 49px wide on an 80px pitch at
// x=152/232/312, heights 113/225/161 centred on y=256 of the 512 canvas)
// in different tile colors, generated as WebP thumbnails. The standard
// default is deliberately NOT among them: a room with no icon ('') is
// rendered live by RoomMark from theme variables (--bg-bar tile,
// --accent bars, the same pairing as the title-bar logo), so it matches
// each viewer's current theme, and clearing an icon stores '' to return
// to it. A picked color is stored like an uploaded picture — rooms
// carry exactly one ≤4096-byte data URL over every transport (LAN
// server, signaling, discovery) — so old clients render it as a plain
// image.
export interface DefaultRoomIcon {
  name: string;
  from: string;
  to: string;
  bars: string;
}

export const defaultRoomIcons: DefaultRoomIcon[] = [
  { name: 'Синяя', from: '#4c8dff', to: '#1d4ed8', bars: '#ffffff' },
  { name: 'Фиолетовая', from: '#8b6cff', to: '#6d28d9', bars: '#ffffff' },
  { name: 'Розовая', from: '#ec4899', to: '#be185d', bars: '#ffffff' },
  { name: 'Красная', from: '#ef4444', to: '#b91c1c', bars: '#ffffff' },
  { name: 'Оранжевая', from: '#ff8a3d', to: '#ea580c', bars: '#ffffff' },
  { name: 'Зелёная', from: '#22c55e', to: '#166534', bars: '#ffffff' },
  { name: 'Бирюзовая', from: '#06b6d4', to: '#0e7490', bars: '#ffffff' }
];

const appIconBars = [
  { x: 152, y: 200, height: 113 },
  { x: 232, y: 144, height: 225 },
  { x: 312, y: 176, height: 161 }
];

let generatedDefaultRoomIcons: string[] | null = null;

function capsule(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
  const r = w / 2;
  ctx.beginPath();
  ctx.moveTo(x, y + r);
  ctx.arc(x + r, y + r, r, Math.PI, 0);
  ctx.lineTo(x + w, y + h - r);
  ctx.arc(x + r, y + h - r, r, 0, Math.PI);
  ctx.closePath();
}

function renderDefaultRoomIcon(variant: DefaultRoomIcon): string {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  // Same size/quality ladder as thumbnail(): flat shapes compress tiny,
  // but guarantee the result passes safeRoomIcon before it is offered.
  for (const [size, quality] of [[80, 0.82], [80, 0.6], [64, 0.82], [48, 0.82], [36, 0.82]] as const) {
    canvas.width = canvas.height = size;
    const gradient = ctx.createLinearGradient(0, 0, 0, size);
    gradient.addColorStop(0, variant.from);
    gradient.addColorStop(1, variant.to);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = variant.bars;
    const unit = size / 512;
    for (const bar of appIconBars) {
      capsule(ctx, bar.x * unit, bar.y * unit, 49 * unit, bar.height * unit);
      ctx.fill();
    }
    const icon = safeRoomIcon(canvas.toDataURL('image/webp', quality));
    if (icon) return icon;
  }
  return '';
}

// All variants as data URLs, generated once and cached (positions are
// kept even for failures so indices stay aligned with defaultRoomIcons).
// Empty outside a DOM context (tests) — callers treat '' as unavailable.
function defaultRoomIconData(): string[] {
  if (generatedDefaultRoomIcons) return generatedDefaultRoomIcons;
  if (typeof document === 'undefined') return [];
  generatedDefaultRoomIcons = defaultRoomIcons.map(renderDefaultRoomIcon);
  return generatedDefaultRoomIcons;
}

export function defaultRoomIcon(index: number): string {
  const data = defaultRoomIconData();
  if (!data.length) return '';
  const normalized = ((index % defaultRoomIcons.length) + defaultRoomIcons.length) % defaultRoomIcons.length;
  return data[normalized] ?? '';
}

// Index of the variant a stored icon was generated from, or -1 for a
// custom upload (and for '' — no icon, which displays as the themed
// standard default).
export function defaultRoomIconIndex(icon: string): number {
  if (!icon) return -1;
  return defaultRoomIconData().indexOf(icon);
}

// The public listing carries thumbnails, never original files or remote URLs.
export function safeRoomIcon(value: unknown): string {
  return typeof value === 'string' && value.length <= 4096 &&
    /^data:image\/webp;base64,UklGR[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : '';
}

export async function thumbnail(file: File): Promise<string> {
  if (!['image/webp', 'image/png', 'image/jpeg'].includes(file.type) || file.size > 8 * 1024 * 1024) {
    throw new Error(tr('Выберите PNG, JPEG или WebP до 8 МБ.'));
  }
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) throw new Error(tr('Не удалось открыть изображение.'));
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error(tr('Не удалось создать миниатюру.'));
    const edge = Math.min(bitmap.width, bitmap.height);
    for (const size of [80, 64, 48, 36]) {
      canvas.width = canvas.height = size;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, (bitmap.width - edge) / 2, (bitmap.height - edge) / 2,
        edge, edge, 0, 0, size, size);
      const icon = safeRoomIcon(canvas.toDataURL('image/webp', 0.82));
      if (icon) return icon;
    }
    throw new Error(tr('Не удалось уменьшить изображение. Выберите другую картинку.'));
  } finally {
    bitmap.close();
  }
}
