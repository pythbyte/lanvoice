import { describe, expect, it } from 'vitest';
import { safeRoomIcon } from './roomIcon';
import { oppositeTheme, themeScheme, themes } from '../theme/themes';

describe('room icons', () => {
  const icon = 'data:image/webp;base64,UklGRiIAAABXRUJQ';
  it('accepts a compact WebP thumbnail', () => expect(safeRoomIcon(icon)).toBe(icon));
  it.each([null, undefined, 'https://example.org/a.png', 'data:image/svg+xml;base64,AAAA',
    icon + ' '.repeat(10), icon + 'A'.repeat(4096)])('rejects invalid source %#', (value) => {
    expect(safeRoomIcon(value)).toBe('');
  });
});

describe('theme pairs', () => {
  it.each(themes)('$label has a reversible opposite mode', ({ id, scheme }) => {
    const other = oppositeTheme(id);
    expect(themeScheme(other)).not.toBe(scheme);
    expect(oppositeTheme(other)).toBe(id);
  });
  it('keeps the requested pairs', () => {
    expect(oppositeTheme('sunset')).toBe('paper');
    expect(oppositeTheme('dark')).toBe('light');
    expect(oppositeTheme('renew')).toBe('renew-light');
  });
});
