<script lang="ts">
  import { cubicOut } from 'svelte/easing';
  import { fade, fly, slide } from 'svelte/transition';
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

  // Chat panel width in stage mode: draggable splitter on the chat's
  // left edge. null = the responsive --panel-w default. Persisted as
  // plain CSS px (the same space the grid template consumes).
  const PANEL_W_KEY = 'lanvoice.chatPanelW';
  const PANEL_W_MIN = 280;
  const STAGE_MIN_W = 300;

  function loadPanelW(): number | null {
    try {
      const n = Number(localStorage.getItem(PANEL_W_KEY));
      return Number.isFinite(n) && n >= PANEL_W_MIN ? Math.round(n) : null;
    } catch {
      return null;
    }
  }

  let panelW = $state<number | null>(loadPanelW());
  let roomEl = $state<HTMLDivElement>();
  let sideEl = $state<HTMLElement>();
  let dragChat = $state(false);
  let resizeStartX = 0;
  let resizeStartW = 0;
  let resizeMaxW = 1000;

  function clampPanelW(w: number): number {
    return Math.min(resizeMaxW, Math.max(PANEL_W_MIN, w));
  }

  function persistPanelW(): void {
    try {
      if (panelW !== null) localStorage.setItem(PANEL_W_KEY, String(panelW));
    } catch {
      // Storage unavailable: width just does not persist.
    }
  }

  function measureMaxW(): number {
    const roomW = roomEl?.clientWidth ?? 0;
    const sideW = sideEl?.clientWidth ?? 210;
    return Math.max(PANEL_W_MIN, Math.min(1000, roomW - sideW - STAGE_MIN_W));
  }

  function onChatResizeDown(e: PointerEvent): void {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const handle = e.currentTarget as HTMLElement;
    const panel = handle.parentElement;
    if (!panel) return;
    resizeStartX = e.clientX;
    resizeStartW = panelW ?? panel.clientWidth;
    resizeMaxW = measureMaxW();
    dragChat = true;
    handle.setPointerCapture(e.pointerId);
    e.preventDefault();
  }

  function onChatResizeMove(e: PointerEvent): void {
    if (!dragChat) return;
    panelW = Math.round(clampPanelW(resizeStartW + (resizeStartX - e.clientX)));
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
    resizeMaxW = measureMaxW();
    const cur = panelW ?? 330;
    if (e.key === 'ArrowLeft') {
      panelW = Math.round(clampPanelW(cur + step));
      e.preventDefault();
    } else if (e.key === 'ArrowRight') {
      panelW = Math.round(clampPanelW(cur - step));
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

<div class="wrap">
  {#if $session.status === 'reconnecting'}
    <div class="reconnect" role="status" transition:slide={{ duration: ms(240), easing: cubicOut }}>
      <span class="rc-text">
        <i class="rc-dot" aria-hidden="true"></i>Соединение потеряно — переподключение, попытка {$session.reconnectAttempt}{#if delaySec > 0}, повтор через {delaySec} с{:else}…{/if}
      </span>
      <button class="btn small" onclick={leave}>Отключиться</button>
    </div>
  {/if}

  <div
    class="room"
    class:no-stage={!showStage}
    class:cinema
    bind:this={roomEl}
    style={panelW !== null ? `--chat-w:${panelW}px` : undefined}
  >
    {#if !cinema}
      <aside class="side" bind:this={sideEl} in:fly={{ x: -28, duration: ms(320), easing: cubicOut }}><ChannelTree onprofile={() => onsettings(true)} /></aside>
    {/if}

    {#if showStage}
      <main class="main" in:fade={{ duration: ms(280) }}>
        <Stage />
      </main>
    {/if}

    {#if !cinema}
      <aside class="panel-col" in:fly={{ x: 28, duration: ms(320), easing: cubicOut }}>
        {#if showStage}
          <button
            type="button"
            class="chat-resize"
            class:dragging={dragChat}
            aria-label="Ширина панели чата"
            title="Тяните, чтобы изменить ширину чата; двойной клик — сбросить"
            onpointerdown={onChatResizeDown}
            onpointermove={onChatResizeMove}
            onpointerup={onChatResizeUp}
            onpointercancel={onChatResizeUp}
            onkeydown={onChatResizeKey}
            ondblclick={resetPanelW}
          ></button>
        {/if}
        <Chat />
      </aside>
    {/if}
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
    /* The chat track is shrinkable (minmax(0, …)): with a fixed track a
     * persisted wide panel pushed the column — and the jump pill anchored
     * to its right edge — past the window's right edge when the window
     * was narrowed. */
    grid-template-columns: var(--sidebar-w) minmax(0, 1fr) minmax(0, var(--chat-w, var(--panel-w)));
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
      grid-template-columns: 210px minmax(0, 1fr) minmax(0, var(--chat-w, 220px));
    }
    .room.no-stage {
      grid-template-columns: 210px minmax(0, 1fr);
    }
  }
  .side {
    border-right: 1px solid var(--border);
  }
  .panel-col {
    position: relative;
    border-left: 1px solid var(--border);
  }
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
