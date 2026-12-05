<script lang="ts">
  import { onMount } from 'svelte';
  import { isTauri } from '@tauri-apps/api/core';
  import { LogicalSize } from '@tauri-apps/api/dpi';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import { settings } from '../core/settings';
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
  let appliedScale: number | null = null;

  const scaled = (w: number, h: number, scale: number) =>
    new LogicalSize(Math.round(w * scale), Math.round(h * scale));

  async function applyWindowSize(inRoom: boolean): Promise<void> {
    if (!isTauri()) return;
    const appWindow = getCurrentWindow();
    const scale = settings.get().uiScale;
    try {
      if (await appWindow.isMaximized()) await appWindow.unmaximize();
      if (inRoom) {
        await appWindow.setSize(scaled(1180, 740, scale));
        await appWindow.setMinSize(scaled(860, 560, scale));
      } else {
        await appWindow.setMinSize(scaled(420, 480, scale));
        await appWindow.setSize(scaled(480, 560, scale));
      }
      await appWindow.center();
    } catch (e) {
      console.error('window resize failed', e);
    }
  }

  /** After a scale increase the window's minimum grows with it; if the
   * current window is below the new minimum, enlarge it to fit — the
   * layout must never be squeezed below its designed CSS size. */
  async function ensureWindowFitsScale(): Promise<void> {
    if (!isTauri()) return;
    const appWindow = getCurrentWindow();
    const scale = settings.get().uiScale;
    const inRoom =
      session.get().status === 'online' || session.get().status === 'reconnecting';
    const minW = Math.round((inRoom ? 860 : 420) * scale);
    const minH = Math.round((inRoom ? 560 : 480) * scale);
    try {
      await appWindow.setMinSize(new LogicalSize(minW, minH));
      const factor = await appWindow.scaleFactor();
      const logical = (await appWindow.innerSize()).toLogical(factor);
      if (logical.width < minW || logical.height < minH) {
        await appWindow.setSize(
          new LogicalSize(Math.max(Math.round(logical.width), minW), Math.max(Math.round(logical.height), minH))
        );
      }
    } catch (e) {
      console.error('window scale fit failed', e);
    }
  }

  onMount(() => {
    const unsubSession = session.subscribe((s) => {
      // 'reconnecting' stays in the room layout: the session is being
      // restored, not left.
      const inRoom = s.status === 'online' || s.status === 'reconnecting';
      if (appliedOnline === inRoom) return;
      appliedOnline = inRoom;
      void applyWindowSize(inRoom);
    });
    const unsubSettings = settings.subscribe((s) => {
      if (appliedScale === s.uiScale) return;
      const first = appliedScale === null;
      appliedScale = s.uiScale;
      if (!first) void ensureWindowFitsScale();
    });
    return () => {
      unsubSession();
      unsubSettings();
    };
  });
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
