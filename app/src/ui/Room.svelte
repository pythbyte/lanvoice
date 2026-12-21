<script lang="ts">
  import { cubicOut } from 'svelte/easing';
  import { CHAT_MIN, chatPanelWidth } from '../core/roomUi';
  import { fade, slide } from 'svelte/transition';
  import { leave } from '../core/controller';
  import { settings } from '../core/settings';
  import { cinemaMode, stageVisible } from '../core/stage';
  import { session } from '../core/state';
  import Chat from './Chat.svelte';
  import ChannelTree from './ChannelTree.svelte';
  import ControlBar from './ControlBar.svelte';
  import Stage from './Stage.svelte';
  import ThemeWelcome from './ThemeWelcome.svelte';
  import { ms } from './motion';
  import { tr } from '../core/i18n';

  let { onsettings }: { onsettings: (profileOnly?: boolean) => void } = $props();

  const delaySec = $derived(Math.ceil($session.reconnectDelayMs / 1000));

  // An offer is visible above the conversation until the user watches.
  // Keep the chat mounted in cinema mode for its drafts and unread counts.
  const showStage = $derived($stageVisible);
  const cinema = $derived($cinemaMode && showStage);

  // Chat panel width in stage mode: draggable splitter on the chat's
  // left edge. null = the responsive default. Persisted as
  // plain CSS px (the same space the grid template consumes).
  const PANEL_W_KEY = 'lanvoice.chatPanelW';
  let panelW = $state<number | null>(loadPanelW());
  let roomWidth = $state(1100);
  let drawer = $state(false);
  let dmUnread = $state<Record<string, number>>({});
  let channelUnread = $state<Record<string, number>>({});
  let showChats = $state(false);
  const compact = $derived((showStage && roomWidth < 1020) || roomWidth < 630);
  const sideWidth = $derived(Math.min(278, Math.max(210, Math.round(roomWidth * 0.22))));
  const sideSpace = $derived(compact ? 0 : sideWidth);
  const visibleW = $derived(chatPanelWidth(roomWidth, sideSpace, panelW));

  $effect(() => {
    if (!compact || cinema) drawer = false;
    if (cinema) showChats = false;
  });

  function handleKey(e: KeyboardEvent) {
    if (e.key === 'Escape' && !document.querySelector('dialog[open]')) drawer = false;
  }

  function loadPanelW(): number | null {
    try {
      const n = Number(localStorage.getItem(PANEL_W_KEY));
      return Number.isFinite(n) && n >= CHAT_MIN ? Math.round(n) : null;
    } catch {
      return null;
    }
  }

  let dragChat = $state(false);
  let resizeStartX = 0;
  let resizeStartW = 0;

  function persistPanelW(): void {
    try {
      if (panelW !== null) localStorage.setItem(PANEL_W_KEY, String(panelW));
    } catch {
      // Storage unavailable: width just does not persist.
    }
  }

  function onChatResizeDown(e: PointerEvent): void {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const handle = e.currentTarget as HTMLElement;
    resizeStartX = e.clientX;
    resizeStartW = visibleW;
    dragChat = true;
    handle.setPointerCapture(e.pointerId);
    e.preventDefault();
  }

  function onChatResizeMove(e: PointerEvent): void {
    if (!dragChat) return;
    panelW = chatPanelWidth(roomWidth, sideSpace, resizeStartW + (resizeStartX - e.clientX) / $settings.uiScale);
  }

  function onChatResizeUp(e: PointerEvent): void {
    if (!dragChat) return;
    dragChat = false;
    const handle = e.currentTarget as HTMLElement;
    if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
    persistPanelW();
  }

  function resetPanelW(): void {
    panelW = null;
    try {
      localStorage.removeItem(PANEL_W_KEY);
    } catch {
      // Storage unavailable: nothing to clear.
    }
  }

  function onChatResizeKey(e: KeyboardEvent): void {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      panelW = chatPanelWidth(roomWidth, sideSpace, visibleW + (e.key === 'ArrowLeft' ? step : -step));
      e.preventDefault();
    } else if (e.key === 'Home') {
      resetPanelW();
      e.preventDefault();
    } else {
      return;
    }
    persistPanelW();
  }
</script>

<svelte:window onkeydown={handleKey} />

<div class="wrap">
  {#if $session.status === 'reconnecting'}
    <div class="reconnect" role="status" transition:slide={{ duration: ms(240), easing: cubicOut }}>
      <span class="rc-text">
        <i class="rc-dot" aria-hidden="true"></i>{$tr('Соединение потеряно — переподключение, попытка {reconnectAttempt}', { reconnectAttempt: $session.reconnectAttempt })}{#if delaySec > 0}{$tr(', повтор через {delaySec} с', { delaySec })}{:else}…{/if}
      </span>
      <button class="btn small" onclick={leave}>{$tr('Отключиться')}</button>
    </div>
  {/if}

  <div
    class="room"
    class:no-stage={!showStage}
    class:cinema
    class:compact
    bind:clientWidth={roomWidth}
    style:--sidebar-w={sideWidth + 'px'}
    style:--chat-w={visibleW + 'px'}
  >
    {#if drawer && compact && !cinema}
      <button class="shade" aria-label={$tr('Скрыть каналы')} onclick={() => (drawer = false)}></button>
    {/if}
    <aside class="side" class:drawer>
      <ChannelTree {dmUnread} {channelUnread} onselect={() => { drawer = false; showChats = false; }}
        onchats={() => { showChats = true; drawer = false; }} />
    </aside>

    {#if showStage}
      <main class="main" in:fade={{ duration: ms(280) }}>
        <Stage />
      </main>
    {/if}

    <aside class="panel-col">
        {#if showStage}
          <button
            type="button"
            class="chat-resize"
            class:dragging={dragChat}
            aria-label={$tr('Ширина панели чата')}
            title={$tr('Тяните, чтобы изменить ширину чата; двойной клик — сбросить')}
            onpointerdown={onChatResizeDown}
            onpointermove={onChatResizeMove}
            onpointerup={onChatResizeUp}
            onpointercancel={onChatResizeUp}
            onkeydown={onChatResizeKey}
            ondblclick={resetPanelW}
          ></button>
        {/if}
      <Chat bind:dmUnread bind:channelUnread bind:showChats {cinema} compact={compact && !drawer} onmenu={() => (drawer = true)} />
    </aside>
  </div>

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
    position: relative;
    grid-template-columns: var(--sidebar-w) minmax(0, 1fr) var(--chat-w);
  }
  .room.no-stage { grid-template-columns: var(--sidebar-w) minmax(0, 1fr); }
  .room.compact { grid-template-columns: minmax(0, 1fr) var(--chat-w); }
  .room.compact.no-stage, .room.cinema { grid-template-columns: minmax(0, 1fr); }
  .side, .panel-col {
    min-height: 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .compact .side { background:var(--side); position:absolute; inset:0 auto 0 0; width:var(--sidebar-w); z-index:12; }
  .shade {
    appearance:none; position:absolute; inset:0; width:100%; height:100%;
    margin:0; border:0; padding:0; border-radius:0; background:var(--backdrop);
    box-shadow:none; z-index:11; cursor:pointer;
  }
  .compact .side:not(.drawer), .cinema .side, .cinema .panel-col { display:none; }
  .side { border-right: 1px solid var(--border); }
  .panel-col { position:relative; }
  .room:not(.no-stage) .panel-col { border-left:1px solid var(--border); }
  /* Splitter on the chat's left edge (stage mode only): a transparent
     grab strip straddling the border, with a thin line that lights up
     on hover/drag. It overlays the stage edge, so it sits above the
     stage stacking context. */
  .chat-resize {
    position: absolute;
    top: 0;
    bottom: 0;
    left: -5px;
    width: 10px;
    z-index: 5;
    cursor: col-resize;
    touch-action: none;
    outline: none;
    appearance: none;
    padding: 0;
    border: 0;
    background: transparent;
  }
  .chat-resize::after {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    left: 4px;
    width: 2px;
    background: transparent;
    transition: background-color 0.15s ease;
  }
  .chat-resize:hover::after,
  .chat-resize:focus-visible::after,
  .chat-resize.dragging::after {
    background: var(--accent);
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
