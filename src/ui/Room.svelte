<script lang="ts">
  import { leave } from '../core/controller';
  import { session } from '../core/state';
  import Chat from './Chat.svelte';
  import ChannelTree from './ChannelTree.svelte';
  import ControlBar from './ControlBar.svelte';
  import Stage from './Stage.svelte';

  let { onsettings }: { onsettings: () => void } = $props();

  const delaySec = $derived(Math.ceil($session.reconnectDelayMs / 1000));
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

  <div class="room">
    <aside class="side"><ChannelTree /></aside>

    <main class="main">
      <Stage />
      <ControlBar {onsettings} />
    </main>

    <aside class="panel-col"><Chat /></aside>
  </div>
</div>

<style>
  .wrap {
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
      grid-template-columns: 190px minmax(0, 1fr) 220px;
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
