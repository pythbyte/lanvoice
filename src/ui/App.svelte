<script lang="ts">
  import { session } from '../core/state';
  import ConnectScreen from './ConnectScreen.svelte';
  import Room from './Room.svelte';
  import Settings from './Settings.svelte';

  let showSettings = $state(false);
</script>

{#if $session.status === 'online'}
  <Room onsettings={() => (showSettings = true)} />
{:else}
  <ConnectScreen onsettings={() => (showSettings = true)} />
{/if}

{#if showSettings}
  <Settings onclose={() => (showSettings = false)} />
{/if}
