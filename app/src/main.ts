import './theme/theme.css';
import { mount } from 'svelte';
import { isTauri } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import App from './ui/App.svelte';
import Overlay from './ui/Overlay.svelte';
import { effectiveUiFont, settings, type Settings } from './core/settings';
import { init } from './core/controller';
import { startOverlaySync } from './core/overlay';
import { ipc } from './core/ipc';
import { debugKeyPresent, refreshDebugKey } from './core/debug';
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
let themeSwitchTimer: number | undefined;

/** Experimental custom UI font: overrides the theme's --font on :root
 * (null = remove the override, theme default applies). */
function applyUiFont(s: Settings): void {
  const root = document.documentElement;
  const uiFont = effectiveUiFont(s);
  if (uiFont) {
    root.style.setProperty('--font', `${JSON.stringify(uiFont)}, system-ui, sans-serif`);
  } else {
    root.style.removeProperty('--font');
  }
}

settings.subscribe((s) => {
  const root = document.documentElement;
  if (isOverlay) {
    // Transparent window: no UI zoom (the window is sized in logical px)
    // and no tray/tint side effects (those belong to the main window).
    root.dataset.theme = s.theme;
    return;
  }
  // Whole-interface scaling via CSS zoom: every px size (fonts, paddings,
  // icon attributes) scales proportionally, nothing reflows squeezed.
  root.style.zoom = String(s.uiScale);
  // Experimental custom UI font, applied before the theme-change
  // early return below so font-only changes (picker selection,
  // experimental toggle) take effect too. The overlay window gets
  // the same value via its snapshot instead (its own debug-key store
  // never refreshes, so the gate would wrongly read as closed there).
  applyUiFont(s);
  if (s.theme === appliedTheme) return;
  // Плавная смена темы: класс с переходом нужно включить и зафиксировать
  // перерасчётом стилей ДО смены data-theme, иначе браузер склеит оба
  // изменения в один кадр и переход переменных не запустится (или
  // стартует рывком). Первая тема после старта приложения не анимируется.
  const animate =
    appliedTheme !== null &&
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (animate) {
    root.classList.add('theme-switching');
    void root.offsetHeight;
  }
  root.dataset.theme = s.theme;
  appliedTheme = s.theme;
  root.style.setProperty('--chat-pattern', chatPatternUrl(s.theme));
  root.style.setProperty('--chat-pattern-opacity', chatPatternOpacity(s.theme));
  const scheme = themeScheme(s.theme);
  // Keep the WebView2 color scheme in sync with the app theme so that
  // native UI (like the screen-share picker) matches light/dark mode.
  void appWindow?.setTheme(scheme).catch(() => undefined);
  // Tint the tray icon with the theme accent.
  void ipc.setTrayIconColor(themeAccent(s.theme)).catch(() => undefined);
  if (animate) {
    window.clearTimeout(themeSwitchTimer);
    // Длительность перехода — --theme-switch-dur в theme.css (0.5s);
    // класс снимаем с запасом, чтобы переход точно завершился. При
    // повторной смене темы таймер перезапускается, а transition на
    // переменных плавно перенацеливается с текущего значения.
    themeSwitchTimer = window.setTimeout(
      () => root.classList.remove('theme-switching'),
      580
    );
  }
});

// The experimental gate depends on the debug-key store, which resolves
// asynchronously at startup — after the first settings emission above
// has already run with the gate closed. Re-apply the font when it
// resolves so a saved custom font takes effect on cold start without
// waiting for the next settings change. (Main window only: the
// overlay's debug store never refreshes; it uses the snapshot font.)
if (!isOverlay) {
  debugKeyPresent.subscribe(() => applyUiFont(settings.get()));
}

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
  // Debug-key gate (debug.key next to the executable): kicked off before
  // init so the store flips as early as the Rust check returns.
  void refreshDebugKey();
  void init();
  startOverlaySync();
}

export default isOverlay
  ? mount(Overlay, { target: document.getElementById('app')! })
  : mount(App, { target: document.getElementById('app')! });
