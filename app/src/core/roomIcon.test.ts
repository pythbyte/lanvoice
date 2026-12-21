import { describe, expect, it } from 'vitest';
import { defaultRoomIcon, defaultRoomIconIndex, defaultRoomIcons, safeRoomIcon } from './roomIcon';
import { oppositeTheme, themeScheme, themes } from '../theme/themes';

describe('room icons', () => {
  const icon = 'data:image/webp;base64,UklGRiIAAABXRUJQ';
  it('accepts a compact WebP thumbnail', () => expect(safeRoomIcon(icon)).toBe(icon));
  it.each([null, undefined, 'https://example.org/a.png', 'data:image/svg+xml;base64,AAAA',
    icon + ' '.repeat(10), icon + 'A'.repeat(4096)])('rejects invalid source %#', (value) => {
    expect(safeRoomIcon(value)).toBe('');
  });
});

describe('default room icons', () => {
  it('stays colourful and unique, with white bars on every variant', () => {
    // The standard (themed) default is not stored, so it is not a
    // variant: these are only the fixed colours a host can pick.
    expect(defaultRoomIcons.length).toBeGreaterThan(1);
    for (const v of defaultRoomIcons) {
      expect(v.bars).toBe('#ffffff');
      expect(v.from).not.toBe(v.to);
    }
    expect(new Set(defaultRoomIcons.map((v) => v.name)).size).toBe(defaultRoomIcons.length);
    expect(new Set(defaultRoomIcons.map((v) => v.from)).size).toBe(defaultRoomIcons.length);
  });

  it('has no stored icon for the implicit default, and none outside a DOM', () => {
    expect(defaultRoomIconIndex('')).toBe(-1);
    // Node has no canvas: generation must degrade to "unavailable", not throw.
    expect(defaultRoomIcon(0)).toBe('');
    expect(defaultRoomIconIndex('data:image/webp;base64,UklGRiIAAABXRUJQ')).toBe(-1);
    expect(defaultRoomIcon(-1)).toBe('');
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
    expect(oppositeTheme('violet')).toBe('lavender');
  });
});
