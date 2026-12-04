<script lang="ts">
  import { connect, updateSettings } from '../core/controller';
  import { settings } from '../core/settings';
  import { session } from '../core/state';
  import Icon from './Icon.svelte';

  let { onsettings }: { onsettings: () => void } = $props();

  let mode = $state<'join' | 'host'>('join');
  let name = $state($settings.name);
  let addr = $state($settings.lastAddr);
  let port = $state($settings.hostPort);
  let password = $state('');

  const busy = $derived($session.status === 'connecting');
  const canGo = $derived(!busy && name.trim().length > 0 && (mode === 'host' || addr.trim().length > 0));

  async function go() {
    if (!canGo) return;
    await updateSettings({ name: name.trim(), lastAddr: addr.trim(), hostPort: port });
    await connect({ addr, name, password, host: mode === 'host', port });
  }
</script>

<div class="screen">
  <div class="card panel">
    <div class="head">
      <h1>LanVoice</h1>
      <button class="icon-btn" title="Настройки" onclick={onsettings}><Icon name="settings" /></button>
    </div>

    <div class="tabs">
      <button class:active={mode === 'join'} onclick={() => (mode = 'join')}>Подключиться</button>
      <button class:active={mode === 'host'} onclick={() => (mode = 'host')}>Создать комнату</button>
    </div>

    <label>
      <span class="dim">Ваше имя</span>
      <input class="input" bind:value={name} maxlength="32" />
    </label>

    {#if mode === 'join'}
      <label>
        <span class="dim">Адрес хоста (IP или IP:порт)</span>
        <input class="input" bind:value={addr} placeholder="192.168.1.10:7777" onkeydown={(e) => e.key === 'Enter' && go()} />
      </label>
    {:else}
      <label>
        <span class="dim">Порт</span>
        <input class="input" type="number" min="1" max="65535" bind:value={port} />
      </label>
    {/if}

    <label>
      <span class="dim">Пароль (необязательно)</span>
      <input class="input" type="password" bind:value={password} onkeydown={(e) => e.key === 'Enter' && go()} />
    </label>

    {#if $session.error}
      <div class="error">{$session.error}</div>
    {/if}

    <button class="btn primary" disabled={!canGo} onclick={go}>
      {busy ? 'Подключение…' : mode === 'host' ? 'Создать и войти' : 'Войти'}
    </button>
  </div>
</div>

<style>
  .screen {
    height: 100%;
    display: grid;
    place-items: center;
  }
  .card {
    width: 400px;
    padding: 28px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  h1 {
    margin: 0;
    font-size: 24px;
  }
  label {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .tabs {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
    background: var(--bg-input);
    padding: 4px;
    border-radius: var(--radius);
  }
  .tabs button {
    padding: 8px;
    border: 0;
    background: transparent;
    border-radius: 8px;
    cursor: pointer;
  }
  .tabs button.active {
    background: var(--accent);
    color: var(--accent-text);
  }
</style>
