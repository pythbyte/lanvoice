<script lang="ts">
  import Chat from './Chat.svelte';
  import ChannelTree from './ChannelTree.svelte';
  import ControlBar from './ControlBar.svelte';
  import Files from './Files.svelte';
  import Stage from './Stage.svelte';

  let { onsettings }: { onsettings: () => void } = $props();

  let tab = $state<'chat' | 'files'>('chat');
</script>

<div class="room">
  <aside class="side"><ChannelTree /></aside>

  <main class="main">
    <Stage />
    <ControlBar {onsettings} />
  </main>

  <aside class="panel-col">
    <div class="tabs">
      <button class:active={tab === 'chat'} onclick={() => (tab = 'chat')}>Чат</button>
      <button class:active={tab === 'files'} onclick={() => (tab = 'files')}>Файлы</button>
    </div>
    <div class="body">
      {#if tab === 'chat'}<Chat />{:else}<Files />{/if}
    </div>
  </aside>
</div>

<style>
  .room {
    height: 100%;
    display: grid;
    grid-template-columns: var(--sidebar-w) 1fr var(--panel-w);
  }
  .side,
  .panel-col {
    background: var(--bg-elev);
    min-height: 0;
    display: flex;
    flex-direction: column;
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
  .tabs {
    display: grid;
    grid-template-columns: 1fr 1fr;
    border-bottom: 1px solid var(--border);
  }
  .tabs button {
    padding: 12px;
    border: 0;
    background: transparent;
    cursor: pointer;
    border-bottom: 2px solid transparent;
  }
  .tabs button.active {
    border-bottom-color: var(--accent);
  }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
</style>
