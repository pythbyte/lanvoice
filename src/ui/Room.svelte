<script lang="ts">
  import { cubicOut } from 'svelte/easing';
  import { fade, fly, slide } from 'svelte/transition';
  import { leave } from '../core/controller';
  import { attachMusicHost } from '../core/music';
  import { settings } from '../core/settings';
  import { cinemaMode, stageVisible } from '../core/stage';
  import { musicMiniPlayer, session } from '../core/state';
  import Chat from './Chat.svelte';
  import ChannelTree from './ChannelTree.svelte';
  import ControlBar from './ControlBar.svelte';
  import Stage from './Stage.svelte';
  import ThemeWelcome from './ThemeWelcome.svelte';
  import { ms } from './motion';

  let { onsettings }: { onsettings: (profileOnly?: boolean) => void } = $props();

  const delaySec = $derived(Math.ceil($session.reconnectDelayMs / 1000));

  // The stage only takes up space once the local user is actually watching
  // something (or sharing themselves) — computed centrally in core/stage.
  // Someone merely starting to share (an offer in the chat strip) must NOT
  // pop the stage open; pressing "Смотреть" is what opens it. (A peer
  // merely joining must not expand it either: their muted receiver tracks
  // exist from negotiation onward, so `p.cam !== null` alone would show
  // an empty stage.)
  const showStage = $derived($stageVisible);
  const cinema = $derived($cinemaMode && showStage);

  // The music player's iframe host lives at Room level (outside the chat
  // panel and cinema conditionals): remounting/moving it would reload the
  // YouTube player. It renders at 4×4, nearly invisible — audio only.
  let musicHostEl = $state<HTMLDivElement>();
  $effect(() => {
    if (musicHostEl) attachMusicHost(musicHostEl);
  });
</script>

<div class="wrap">
  {#if $session.status === 'reconnecting'}
    <div class="reconnect" role="status" transition:slide={{ duration: ms(240), easing: cubicOut }}>
      <span class="rc-text">
        <i class="rc-dot" aria-hidden="true"></i>Соединение потеряно — переподключение, попытка {$session.reconnectAttempt}{#if delaySec > 0}, повтор через {delaySec} с{:else}…{/if}
      </span>
      <button class="btn small" onclick={leave}>Отключиться</button>
    </div>
  {/if}

  <div class="room" class:no-stage={!showStage} class:cinema>
    {#if !cinema}
      <aside class="side" in:fly={{ x: -28, duration: ms(320), easing: cubicOut }}><ChannelTree onprofile={() => onsettings(true)} /></aside>
    {/if}

    {#if showStage}
      <main class="main" in:fade={{ duration: ms(280) }}>
        <Stage />
      </main>
    {/if}

    {#if !cinema}
      <aside class="panel-col" in:fly={{ x: 28, duration: ms(320), easing: cubicOut }}><Chat /></aside>
    {/if}
  </div>

  <div class="music-host" class:mini={$musicMiniPlayer} bind:this={musicHostEl} aria-hidden="true"></div>

  <ControlBar {onsettings} />

  {#if $settings.onboardingDone && !$settings.themePromptSeen}
    <ThemeWelcome />
  {/if}
</div>

<style>
  .wrap {
    position: relative;
    height: 100%;
    display: flex;
    flex-direction: column;
  }
  .reconnect {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 14px;
    background: var(--bg-elev);
    border-bottom: 1px solid var(--border);
    color: var(--text);
    font-size: 13px;
  }
  .room {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: var(--sidebar-w) minmax(0, 1fr) var(--panel-w);
  }
  .room.no-stage {
    grid-template-columns: var(--sidebar-w) minmax(0, 1fr);
  }
  .room.cinema {
    grid-template-columns: minmax(0, 1fr);
  }
  .side,
  .panel-col {
    background: var(--bg-elev);
    min-height: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  @media (max-width: 920px) {
    .room {
      grid-template-columns: 210px minmax(0, 1fr) 220px;
    }
    .room.no-stage {
      grid-template-columns: 210px minmax(0, 1fr);
    }
  }
  .side {
    border-right: 1px solid var(--border);
  }
  .panel-col {
    border-left: 1px solid var(--border);
  }
  .main {
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .rc-text {
    display: inline-flex;
    align-items: center;
    gap: 10px;
  }
  .music-host {
    position: fixed;
    left: 2px;
    bottom: 2px;
    width: 4px;
    height: 4px;
    overflow: hidden;
    opacity: 0.01;
    pointer-events: none;
    z-index: 6;
  }
  /* Mini-player fallback: a real visible player (same permanent iframe,
   * only resized — never reparented) so one click inside YouTube itself
   * can unblock autoplay-with-sound for the hidden 4×4 mode. */
  .music-host.mini {
    left: 10px;
    bottom: 64px;
    width: 192px;
    height: 108px;
    opacity: 1;
    pointer-events: auto;
    border-radius: 8px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
    background: #000;
  }
  .music-host :global(iframe) {
    width: 100%;
    height: 100%;
    border: 0;
    display: block;
  }
  .rc-dot {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--danger);
    animation: lv-dot-pulse 1.1s ease-in-out infinite;
  }
  .side,
  .panel-col {
    transition:
      background-color 0.3s ease,
      border-color 0.3s ease;
  }
</style>
