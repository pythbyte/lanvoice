<script lang="ts">
  import { onMount } from 'svelte';
  import { fade } from 'svelte/transition';
  import { getVersion } from '@tauri-apps/api/app';
  import { isTauri } from '@tauri-apps/api/core';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import { ms } from './motion';
  import { session, LONG_SERVER_NAME_CHARS } from '../core/state';
  import Icon from './Icon.svelte';
  import Logo from './Logo.svelte';
  import CloseDialog from './CloseDialog.svelte';
  import { settings } from '../core/settings';
  import { quitApp, updateSettings } from '../core/controller';

  import { oppositeTheme, themes, themeScheme } from '../theme/themes';
  import { tr } from '../core/i18n';

  const nextTheme = $derived(oppositeTheme($settings.theme));
  const nextLabel = $derived($tr('Включить {theme}', { theme: $tr(themes.find((t) => t.id === nextTheme)?.label ?? '') }));

  const appWindow = isTauri() ? getCurrentWindow() : null;
  // A server name longer than the sidebar can hold moves up here, after
  // "LanVoice", separated by an em dash (and disappears from the sidebar).
  const longServerName = $derived(
    $session.serverName.length > LONG_SERVER_NAME_CHARS ? $session.serverName : ''
  );
  // Fallback for plain-browser dev; keep in sync with package.json /
  // tauri.conf.json version (getVersion() is authoritative under Tauri).
  let appVersion = $state('0.5.0');
  let maximized = $state(false);
  // The X button asks first: hide to the tray (the old close behaviour)
  // or quit the app entirely.
  let showCloseDialog = $state(false);

  async function syncMaximized(): Promise<void> {
    if (!appWindow) return;
    try {
      maximized = await appWindow.isMaximized();
    } catch {
      return;
    }
  }

  onMount(() => {
    if (!appWindow) return;
    void getVersion()
      .then((v) => (appVersion = v))
      .catch(() => undefined);
    void syncMaximized();
    let unlisten: (() => void) | undefined;
    void appWindow
      .onResized(() => void syncMaximized())
      .then((fn) => (unlisten = fn))
      .catch(() => undefined);
    return () => unlisten?.();
  });

  function minimize(): void {
    void appWindow?.minimize();
  }

  function toggleMaximize(): void {
    void appWindow?.toggleMaximize();
  }

  function closeToTray(): void {
    showCloseDialog = false;
    // close() is intercepted in main.rs: the window hides to the tray
    // (with its notification) instead of quitting — the old X behaviour.
    void appWindow?.close();
  }
</script>

<header class="titlebar" data-tauri-drag-region="deep">
  <div class="brand">
    <Logo height={22} />
    <span class="name">LanVoice</span>
    <span class="version">v{appVersion}</span>
    {#if longServerName}
      <span class="sep" aria-hidden="true" transition:fade={{ duration: ms(200) }}>—</span>
      <span class="server" title={longServerName} transition:fade={{ duration: ms(200) }}>{longServerName}</span>
    {/if}
  </div>

  <div class="controls">
    <button title={nextLabel} aria-label={nextLabel} onclick={() => updateSettings({ theme: nextTheme })}>
      <Icon name={themeScheme(nextTheme) === 'dark' ? 'moon' : 'sun'} size={17} />
    </button>
    <button type="button" title={$tr('Свернуть')} aria-label={$tr('Свернуть')} onclick={minimize}>
      <Icon name="minimize" size={12} />
    </button>
    <button
      type="button"
      title={maximized ? $tr('Восстановить') : $tr('Развернуть')}
      aria-label={maximized ? $tr('Восстановить') : $tr('Развернуть')}
      onclick={toggleMaximize}
    >
      <Icon name={maximized ? 'restore' : 'maximize'} size={12} />
    </button>
    <button type="button" class="close" title={$tr('Закрыть')} aria-label={$tr('Закрыть')} onclick={() => (showCloseDialog = true)}>
      <Icon name="close" size={12} />
    </button>
  </div>
</header>

{#if showCloseDialog}
  <CloseDialog
    onclose={() => (showCloseDialog = false)}
    ontray={closeToTray}
    onquit={() => void quitApp()}
  />
{/if}

<style>
  .titlebar {
    flex: none;
    height: 44px;
    display: flex;
    align-items: center;
    background: var(--bg-bar);
    border-bottom: 1px solid var(--border);
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 0 14px;
    height: 100%;
    min-width: 0;
  }

  .name {
    font-size: 16px;
    font-weight: 700;
    letter-spacing: -0.4px;
    flex: none;
  }

  .version {
    font-size: 11px;
    font-weight: 500;
    letter-spacing: 0.2px;
    color: var(--text-dim);
    padding: 2px 6px;
    border: 1px solid var(--border);
    border-radius: 5px;
    flex: none;
  }

  .sep {
    color: var(--text-dim);
    flex: none;
  }

  .server {
    font-size: 13px;
    font-weight: 500;
    color: var(--text-dim);
    max-width: 40vw;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }

  .controls {
    margin-left: auto;
    display: flex;
    align-self: stretch;
  }

  .controls button {
    display: grid;
    place-items: center;
    width: 46px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text-dim);
    cursor: default;
  }

  .controls button:hover {
    background: var(--bg-hover);
    color: var(--text);
  }

  .controls button:active {
    background: var(--border);
  }

  .controls button.close:hover {
    background: var(--danger);
    color: #fff;
  }

  .controls button.close:active {
    background: #c94a47;
  }

  .controls button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
</style>
