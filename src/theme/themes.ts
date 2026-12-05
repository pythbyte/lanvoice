export const themes = [
  { id: 'dark', label: 'Классика', scheme: 'dark', preview: ['#0f1115', '#1d222b', '#4c8dff'] },
  { id: 'light', label: 'Светлая', scheme: 'light', preview: ['#f3f5f9', '#ffffff', '#2f6fe4'] },
  { id: 'carbon', label: 'Карбон', scheme: 'dark', preview: ['#0a0a0a', '#1f1f1f', '#ffc800'] },
  { id: 'rose', label: 'Розовая', scheme: 'dark', preview: ['#1a0f14', '#301b26', '#ff4f9a'] },
  { id: 'forest', label: 'Тёмно-зелёная', scheme: 'dark', preview: ['#0c1410', '#1a2a21', '#3ddc84'] },
  { id: 'ocean', label: 'Океан', scheme: 'dark', preview: ['#0a1620', '#163044', '#1ec8d8'] },
  { id: 'violet', label: 'Ультрафиолет', scheme: 'dark', preview: ['#120f1d', '#251f3a', '#8b6cff'] },
  { id: 'sunset', label: 'Закат', scheme: 'dark', preview: ['#1a0f0c', '#33211a', '#ff7a3d'] },
  { id: 'neon', label: 'Неон', scheme: 'dark', preview: ['#07070d', '#151527', '#00f0ff'] }
] as const;

export type ThemeId = (typeof themes)[number]['id'];

export function isThemeId(value: unknown): value is ThemeId {
  return themes.some((t) => t.id === value);
}

export function themeScheme(id: ThemeId): 'dark' | 'light' {
  return themes.find((t) => t.id === id)?.scheme ?? 'dark';
}
