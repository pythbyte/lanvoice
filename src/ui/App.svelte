<script lang="ts">
  import { session } from '../core/state';
  import ConnectScreen from './ConnectScreen.svelte';
  import Room from './Room.svelte';
  import Settings from './Settings.svelte';
  import TitleBar from './TitleBar.svelte';

  let showSettings = $state(false);
</script>

<div class="app">
  <TitleBar />
  <div class="content">
    {#if $session.status === 'online'}
      <Room onsettings={() => (showSettings = true)} />
    {:else}
      <ConnectScreen onsettings={() => (showSettings = true)} />
    {/if}
  </div>
</div>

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
