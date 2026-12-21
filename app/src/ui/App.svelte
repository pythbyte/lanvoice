<script lang="ts">
  import { onMount } from 'svelte';
  import { fade } from 'svelte/transition';
  import { isTauri } from '@tauri-apps/api/core';
  import { LogicalSize } from '@tauri-apps/api/dpi';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import { settings } from '../core/settings';
  import { debugKeyPresent } from '../core/debug';
  import { session } from '../core/state';
  import ConnectScreen from './ConnectScreen.svelte';
  import ContextMenu from './ContextMenu.svelte';
  import FirstRunSetup from './FirstRunSetup.svelte';
  import Room from './Room.svelte';
  import Settings from './Settings.svelte';
  import TitleBar from './TitleBar.svelte';
  import UpdateNotice from './UpdateNotice.svelte';
  import { leaveScreen, ms } from './motion';

  let showSettings = $state(false);
  // Opened from the own participant card: Settings shows the profile
  // fields only (no tab bar, no other sections).
  let settingsProfileOnly = $state(false);

  function openSettings(profileOnly = false): void {
    settingsProfileOnly = profileOnly;
    showSettings = true;
  }

  const screen = $derived(
    $session.status === 'online' || $session.status === 'reconnecting'
      ? 'room'
      : !$settings.onboardingDone
        ? 'setup'
        : 'connect'
  );

  // Debug re-entry into the first-run wizard (Settings -> Profile ->
  // "Отладка"). Deliberately NOT settings.onboardingDone = false: that flag
  // is persisted, and online it would not even show (Room takes priority
  // below) — after leaving the room the wizard would ambush the user.
  // An ephemeral overlay instead: the room/connect screen underneath stays
  // mounted, and «Выйти»/«Завершить настройку» just drops the overlay.
  let debugFirstRun = $state(false);

  // The connect screen is just a small form, so it gets a compact window.
  // The room and the first-run wizard (two-column layout, camera preview)
  // need the full-size window; leaving either returns to compact. This only
  // runs on mode transitions, so manual resizes are left alone.
  //
  // Subscribed explicitly instead of an $effect over $session: our stores are
  // a tiny custom writable, and subscribe() is the reliable contract.
  // Window commands need matching ACL permissions in
  // src-tauri/capabilities/default.json (allow-set-size etc.).
  let appliedMode: 'compact' | 'full' | null = null;
  let appliedScale: number | null = null;

  const scaled = (w: number, h: number, scale: number) =>
    new LogicalSize(Math.round(w * scale), Math.round(h * scale));

  /** Full-size for the room and for the first-run wizard (the real one
   * shown offline, or the debug overlay); compact only for the connect
   * screen. Mirrors the {#if} priority in the template below. */
  function windowMode(): 'compact' | 'full' {
    const s = session.get();
    if (s.status === 'online' || s.status === 'reconnecting') return 'full';
    if (debugFirstRun || !settings.get().onboardingDone) return 'full';
    return 'compact';
  }

  function syncWindowSize(): void {
    const mode = windowMode();
    if (appliedMode === mode) return;
    appliedMode = mode;
    void applyWindowSize(mode);
  }

  function openDebugFirstRun(): void {
    showSettings = false;
    debugFirstRun = true;
    syncWindowSize();
  }

  function closeDebugFirstRun(): void {
    debugFirstRun = false;
    syncWindowSize();
  }

  async function applyWindowSize(mode: 'compact' | 'full'): Promise<void> {
    if (!isTauri()) return;
    const appWindow = getCurrentWindow();
    const scale = settings.get().uiScale;
    try {
      if (await appWindow.isMaximized()) await appWindow.unmaximize();
      if (mode === 'full') {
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
    const full = windowMode() === 'full';
    const minW = Math.round((full ? 860 : 420) * scale);
    const minH = Math.round((full ? 560 : 480) * scale);
    try {
      // A maximized window gets its size from the work area, so it cannot
      // squeeze below the new minimum — but raising the min size here
      // makes Windows restore the window out of the maximized state
      // mid-drag of the scale slider (it jumps back to its pre-maximize
      // rect). Skip while maximized; on unmaximize the OS clamps the
      // restored rect to whatever minimum is current then.
      if (await appWindow.isMaximized()) return;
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
    const unsubSession = session.subscribe(() => {
      // 'reconnecting' stays in the room layout: the session is being
      // restored, not left (windowMode treats it as full-size).
      syncWindowSize();
    });
    const unsubSettings = settings.subscribe((s) => {
      if (appliedScale !== s.uiScale) {
        const first = appliedScale === null;
        appliedScale = s.uiScale;
        if (!first) void ensureWindowFitsScale();
      }
      // onboardingDone flips when the wizard finishes, which also switches
      // the window mode (full wizard -> compact connect screen).
      syncWindowSize();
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
    {#key screen}
      <div class="screen-host" class:connect-screen={screen === 'connect'} out:leaveScreen>
        {#if screen === 'room'}
          <Room onsettings={openSettings} />
        {:else if screen === 'setup'}
          <FirstRunSetup />
        {:else}
          <ConnectScreen />
        {/if}
      </div>
    {/key}
  </div>
</div>

<ContextMenu />

<UpdateNotice />

{#if showSettings}
  <Settings
    profileOnly={settingsProfileOnly}
    onclose={() => (showSettings = false)}
    ondebugfirstrun={openDebugFirstRun}
  />
{/if}

{#if debugFirstRun && $debugKeyPresent && $settings.developerMode}
  <div class="debug-first-run" transition:fade={{ duration: ms(180) }}>
    <FirstRunSetup onexit={closeDebugFirstRun} onfinish={closeDebugFirstRun} />
  </div>
{/if}

<style>
  .app {
    height: 100%;
    display: flex;
    flex-direction: column;
  }
  .content {
    position: relative;
    flex: 1;
    min-height: 0;
  }
  .screen-host {
    height: 100%;
  }
  .screen-host:not(.connect-screen) {
    animation: lv-screen-in 0.34s var(--ease-out) backwards;
  }
  .debug-first-run {
    position: fixed;
    inset: 0;
    z-index: 50;
    background: var(--bg);
    overflow-y: auto;
  }
</style>
