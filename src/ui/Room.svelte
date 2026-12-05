<script lang="ts">
  import Chat from './Chat.svelte';
  import ChannelTree from './ChannelTree.svelte';
  import ControlBar from './ControlBar.svelte';
  import Stage from './Stage.svelte';

  let { onsettings }: { onsettings: () => void } = $props();
</script>

<div class="room">
  <aside class="side"><ChannelTree /></aside>

  <main class="main">
    <Stage />
    <ControlBar {onsettings} />
  </main>

  <aside class="panel-col"><Chat /></aside>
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
</style>
