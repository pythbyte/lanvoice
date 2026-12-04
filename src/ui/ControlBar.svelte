<script lang="ts">
  import { leave, toggleCamera, toggleDeafen, toggleMute, toggleScreen } from '../core/controller';
  import { settings } from '../core/settings';
  import { local } from '../core/state';
  import Icon from './Icon.svelte';

  let { onsettings }: { onsettings: () => void } = $props();

  const micOff = $derived($local.muted || $local.deafened || !$local.micAvailable);
</script>

<div class="bar">
  <div class="group">
    <button class="icon-btn" class:danger={micOff} title="Микрофон" onclick={toggleMute}>
      <Icon name={micOff ? 'mic-off' : 'mic'} size={20} />
    </button>
    <button class="icon-btn" class:danger={$local.deafened} title="Звук" onclick={toggleDeafen}>
      <Icon name={$local.deafened ? 'headphones-off' : 'headphones'} size={20} />
    </button>
    <button class="icon-btn" class:active={$local.cam !== null} title="Камера" onclick={toggleCamera}>
      <Icon name={$local.cam ? 'camera' : 'camera-off'} size={20} />
    </button>
    <button class="icon-btn" class:active={$local.screen !== null} title="Демонстрация экрана" onclick={toggleScreen}>
      <Icon name={$local.screen ? 'monitor' : 'monitor-off'} size={20} />
    </button>
  </div>

  <div class="status dim">
    {#if $settings.micMode === 'ptt'}
      <span class="ptt" class:on={$local.pttDown}>PTT: {$settings.pttKey}</span>
    {:else}
      Открытый микрофон
    {/if}
  </div>

  <div class="group">
    <button class="icon-btn" title="Настройки" onclick={onsettings}><Icon name="settings" size={20} /></button>
    <button class="icon-btn danger" title="Выйти" onclick={leave}><Icon name="leave" size={20} /></button>
  </div>
</div>

<style>
  .bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 12px 16px;
    border-top: 1px solid var(--border);
    background: var(--bg-elev);
  }
  .group {
    display: flex;
    gap: 10px;
  }
  .ptt {
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid var(--border);
  }
  .ptt.on {
    background: var(--ok);
    border-color: var(--ok);
    color: #fff;
  }
</style>
