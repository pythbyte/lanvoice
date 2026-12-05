<script lang="ts">
  import { onMount } from 'svelte';
  import { isTauri } from '@tauri-apps/api/core';
  import { LogicalSize } from '@tauri-apps/api/dpi';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import { session } from '../core/state';
  import ConnectScreen from './ConnectScreen.svelte';
  import ContextMenu from './ContextMenu.svelte';
  import Room from './Room.svelte';
  import Settings from './Settings.svelte';
  import TitleBar from './TitleBar.svelte';

  let showSettings = $state(false);

  // The connect screen is just a small form, so the app starts in a compact
  // window. Entering a room needs the full layout, and leaving the room
  // returns to the compact connect window. This only runs on the
  // offline <-> online transition, so manual resizes are left alone.
  //
  // Subscribed explicitly instead of an $effect over $session: our stores are
  // a tiny custom writable, and subscribe() is the reliable contract.
  // Window commands need matching ACL permissions in
  // src-tauri/capabilities/default.json (allow-set-size etc.).
  let appliedOnline: boolean | null = null;

  async function applyWindowSize(inRoom: boolean): Promise<void> {
    if (!isTauri()) return;
    const appWindow = getCurrentWindow();
    try {
      if (await appWindow.isMaximized()) await appWindow.unmaximize();
      if (inRoom) {
        await appWindow.setSize(new LogicalSize(1180, 740));
        await appWindow.setMinSize(new LogicalSize(860, 560));
      } else {
        await appWindow.setMinSize(new LogicalSize(420, 480));
        await appWindow.setSize(new LogicalSize(480, 560));
      }
      await appWindow.center();
    } catch (e) {
      console.error('window resize failed', e);
    }
  }

  onMount(() =>
    session.subscribe((s) => {
      // 'reconnecting' stays in the room layout: the session is being
      // restored, not left.
      const inRoom = s.status === 'online' || s.status === 'reconnecting';
      if (appliedOnline === inRoom) return;
      appliedOnline = inRoom;
      void applyWindowSize(inRoom);
    })
  );
</script>

<div class="app">
  <TitleBar />
  <div class="content">
    {#if $session.status === 'online' || $session.status === 'reconnecting'}
      <Room onsettings={() => (showSettings = true)} />
    {:else}
      <ConnectScreen onsettings={() => (showSettings = true)} />
    {/if}
  </div>
</div>

<ContextMenu />

{#if showSettings}
  <Settings onclose={() => (showSettings = false)} />
{/if}

<style>
  .app {
    height: 100%;
    display: flex;
    flex-direction: column;
  }
  .content {
    flex: 1;
    min-height: 0;
  }
</style>
