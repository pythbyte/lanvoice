import './theme/theme.css';
import { mount } from 'svelte';
import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import App from './ui/App.svelte';
import Overlay from './ui/Overlay.svelte';
import { settings } from './core/settings';
import { init } from './core/controller';
import { startOverlaySync } from './core/overlay';
import { ipc } from './core/ipc';
import { themeAccent, themeScheme, type ThemeId } from './theme/themes';
import { chatPatternOpacity, chatPatternUrl } from './theme/chatPatterns';

const appWindow = isTauri() ? getCurrentWindow() : null;
// The `overlay` window mounts the participants overlay instead of the app:
// no controller init (no second socket/mic/WebRTC in that webview) — it only
// renders snapshots the main window pushes via core/overlay.ts.
const isOverlay = appWindow?.label === 'overlay';
// Gate for Overlay.svelte's :global(html/body/#app) transparency rule: both
// windows share one CSS bundle, so that rule must only match here — in the
// main window it would kill the per-theme body backgrounds (see that file).
if (isOverlay) document.documentElement.classList.add('overlay-window');
let appliedTheme: ThemeId | null = null;

settings.subscribe((s) => {
  document.documentElement.dataset.theme = s.theme;
  if (isOverlay) {
    // Transparent window: no UI zoom (the window is sized in logical px)
    // and no tray/tint side effects (those belong to the main window).
    return;
  }
  // Whole-interface scaling via CSS zoom: every px size (fonts, paddings,
  // icon attributes) scales proportionally, nothing reflows squeezed.
  document.documentElement.style.zoom = String(s.uiScale);
  if (s.theme === appliedTheme) return;
  appliedTheme = s.theme;
  document.documentElement.style.setProperty('--chat-pattern', chatPatternUrl(s.theme));
  document.documentElement.style.setProperty('--chat-pattern-opacity', chatPatternOpacity(s.theme));
  const scheme = themeScheme(s.theme);
  // Keep the WebView2 color scheme in sync with the app theme so that
  // native UI (like the screen-share picker) matches light/dark mode.
  void appWindow?.setTheme(scheme).catch(() => undefined);
  // Tint the tray icon with the theme accent.
  void ipc.setTrayIconColor(themeAccent(s.theme)).catch(() => undefined);
});

// Suppress the WebView's built-in menu (video controls, reload, etc.),
// but keep it in editable fields so copy/paste still works there.
window.addEventListener(
  'contextmenu',
  (event) => {
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')
    ) {
      return;
    }
    event.preventDefault();
  },
  { capture: true }
);

if (!isOverlay) {
  void init();
  startOverlaySync();
}

export default isOverlay
  ? mount(Overlay, { target: document.getElementById('app')! })
  : mount(App, { target: document.getElementById('app')! });
