// The public listing carries thumbnails, never original files or remote URLs.
export function safeRoomIcon(value: unknown): string {
  return typeof value === 'string' && value.length <= 4096 &&
    /^data:image\/webp;base64,UklGR[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : '';
}

export async function thumbnail(file: File): Promise<string> {
  if (!['image/webp', 'image/png', 'image/jpeg'].includes(file.type) || file.size > 8 * 1024 * 1024) {
    throw new Error('Выберите PNG, JPEG или WebP до 8 МБ.');
  }
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) throw new Error('Не удалось открыть изображение.');
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Не удалось создать миниатюру.');
    const edge = Math.min(bitmap.width, bitmap.height);
    for (const size of [80, 64, 48, 36]) {
      canvas.width = canvas.height = size;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, (bitmap.width - edge) / 2, (bitmap.height - edge) / 2,
        edge, edge, 0, 0, size, size);
      const icon = safeRoomIcon(canvas.toDataURL('image/webp', 0.82));
      if (icon) return icon;
    }
    throw new Error('Не удалось уменьшить изображение. Выберите другую картинку.');
  } finally {
    bitmap.close();
  }
}
