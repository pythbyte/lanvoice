<script lang="ts">
  import { onMount } from 'svelte';
  import { isTauri } from '@tauri-apps/api/core';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import Icon from './Icon.svelte';

  const appWindow = isTauri() ? getCurrentWindow() : null;
  let maximized = $state(false);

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

  function close(): void {
    void appWindow?.close();
  }
</script>

<header class="titlebar" data-tauri-drag-region="deep">
  <div class="brand">
    <span class="logo" aria-hidden="true"><span></span><span></span><span></span></span>
    <span class="name">LanVoice</span>
  </div>

  <div class="controls">
    <button type="button" title="Свернуть" aria-label="Свернуть" onclick={minimize}>
      <Icon name="minimize" size={12} />
    </button>
    <button
      type="button"
      title={maximized ? 'Восстановить' : 'Развернуть'}
      aria-label={maximized ? 'Восстановить' : 'Развернуть'}
      onclick={toggleMaximize}
    >
      <Icon name={maximized ? 'restore' : 'maximize'} size={12} />
    </button>
    <button type="button" class="close" title="Закрыть" aria-label="Закрыть" onclick={close}>
      <Icon name="close" size={12} />
    </button>
  </div>
</header>

<style>
  .titlebar {
    flex: none;
    height: 40px;
    display: flex;
    align-items: center;
    background: var(--bg-elev);
    border-bottom: 1px solid var(--border);
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 0 14px;
    height: 100%;
  }

  .logo {
    display: flex;
    align-items: center;
    gap: 2px;
    height: 16px;
  }

  .logo span {
    display: block;
    width: 3px;
    border-radius: 2px;
    background: var(--accent);
  }

  .logo span:nth-child(1) {
    height: 7px;
    opacity: 0.55;
  }

  .logo span:nth-child(2) {
    height: 14px;
  }

  .logo span:nth-child(3) {
    height: 10px;
    opacity: 0.75;
  }

  .name {
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.2px;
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
