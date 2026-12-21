import { localeTag, tr } from '../core/i18n';

export function formatSize(bytes: number): string {
  if (bytes < 1024) return tr('{bytes} Б', { bytes });
  const units = [tr('КБ'), tr('МБ'), tr('ГБ'), tr('ТБ')];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[i]}`;
}

export function formatDay(ts: number): string {
  const day = new Date(ts);
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((startOf(new Date()) - startOf(day)) / 86_400_000);
  if (diff === 0) return tr('Сегодня');
  if (diff === 1) return tr('Вчера');
  return day.toLocaleDateString(localeTag(), {
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });
}

export function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
