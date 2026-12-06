<script lang="ts">
  import { leave } from '../core/controller';
  import { settings } from '../core/settings';
  import { local, peers, session } from '../core/state';
  import Chat from './Chat.svelte';
  import ChannelTree from './ChannelTree.svelte';
  import ControlBar from './ControlBar.svelte';
  import Stage from './Stage.svelte';
  import ThemeWelcome from './ThemeWelcome.svelte';

  let { onsettings }: { onsettings: () => void } = $props();

  const delaySec = $derived(Math.ceil($session.reconnectDelayMs / 1000));

  // The stage only takes up space once there is a tile to show — mirroring
  // Stage's own tile conditions. (A peer merely joining must not expand
  // it: their muted receiver tracks exist from negotiation onward, so
  // `p.cam !== null` alone would show an empty stage.)
  const showStage = $derived.by(() => {
    if ($local.cam || $local.screen) return true;
    return Object.values($peers).some(
      (p) =>
        p.channel === $session.channel &&
        ((p.state.camera && p.camWatching && p.cam !== null) || (p.state.screen && p.watching))
    );
  });
</script>

<div class="wrap">
  {#if $session.status === 'reconnecting'}
    <div class="reconnect" role="status">
      <span>
        Соединение потеряно — переподключение, попытка {$session.reconnectAttempt}{#if delaySec > 0}, повтор через {delaySec} с{:else}…{/if}
      </span>
      <button class="btn small" onclick={leave}>Отключиться</button>
    </div>
  {/if}

  <div class="room" class:no-stage={!showStage}>
    <aside class="side"><ChannelTree /></aside>

    {#if showStage}
      <main class="main">
        <Stage />
      </main>
    {/if}

    <aside class="panel-col"><Chat /></aside>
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
    grid-template-columns: var(--sidebar-w) minmax(0, 1fr) var(--panel-w);
  }
  .room.no-stage {
    grid-template-columns: var(--sidebar-w) minmax(0, 1fr);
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
</style>
