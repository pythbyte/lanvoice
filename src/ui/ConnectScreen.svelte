<script lang="ts">
  import { onMount } from 'svelte';
  import { connect, updateSettings } from '../core/controller';
  import { scanLan, type DiscoveredServer } from '../core/discovery';
  import { forgetServer, settings } from '../core/settings';
  import { session } from '../core/state';
  import Icon from './Icon.svelte';

  let { onsettings }: { onsettings: () => void } = $props();

  let mode = $state<'join' | 'host'>('join');
  let name = $state($settings.name);
  let addr = $state($settings.lastAddr);
  let port = $state($settings.hostPort);
  let password = $state('');
  let showPassword = $state(false);

  let discovered = $state<DiscoveredServer[]>([]);
  let scanning = $state(false);
  let scanDone = $state(false);
  let selectedAddr = $state('');
  let scanToken = 0;

  const busy = $derived($session.status === 'connecting' || $session.status === 'reconnecting');
  const targetAddr = $derived(selectedAddr || addr);
  const targetProtected = $derived(
    discovered.find((s) => s.addr === targetAddr)?.password_protected ??
      $settings.recentServers.find((s) => s.addr === targetAddr)?.passwordProtected ??
      false
  );
  // Manual IP entry is offered only when the scan found nothing.
  const showManual = $derived(mode === 'join' && scanDone && discovered.length === 0);
  const canGo = $derived(
    !busy &&
      name.trim().length > 0 &&
      (mode === 'host' ||
        ((selectedAddr !== '' || showManual) &&
          targetAddr.trim().length > 0 &&
          !(targetProtected && password.length === 0)))
  );

  async function runScan() {
    const token = ++scanToken;
    scanning = true;
    scanDone = false;
    discovered = [];
    selectedAddr = '';
    try {
      const found = await scanLan((server) => {
        if (token !== scanToken) return;
        if (!discovered.some((s) => s.addr === server.addr)) {
          discovered = [...discovered, server];
        }
      });
      if (token === scanToken) discovered = found;
    } catch {
      if (token === scanToken) discovered = [];
    } finally {
      if (token === scanToken) {
        scanning = false;
        scanDone = true;
      }
    }
  }

  onMount(() => {
    void runScan();
  });

  function chooseServer(serverAddr: string) {
    selectedAddr = serverAddr;
    addr = serverAddr;
  }

  function removeRecent(e: MouseEvent, recentAddr: string) {
    e.stopPropagation();
    if (selectedAddr === recentAddr) selectedAddr = '';
    void updateSettings({
      recentServers: forgetServer($settings.recentServers, recentAddr)
    });
  }

  async function go() {
    if (!canGo) return;
    const target = mode === 'host' ? addr.trim() : targetAddr.trim();
    addr = target;
    await updateSettings({ name: name.trim(), lastAddr: target, hostPort: port });
    await connect({ addr: target, name, password, host: mode === 'host', port });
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
      <div class="section-head">
        <span class="dim">Найденные комнаты</span>
        <button
          class="icon-btn small"
          class:spinning={scanning}
          title="Повторить сканирование"
          disabled={scanning}
          onclick={() => void runScan()}
        >
          <Icon name="refresh" size={15} />
        </button>
      </div>

      {#if scanning && discovered.length === 0}
        <div class="dim small-text">Сканирование локальной сети…</div>
      {/if}

      {#if discovered.length > 0}
        <div class="server-list">
          {#each discovered as server (server.addr)}
            <button
              class="server-row"
              class:selected={selectedAddr === server.addr}
              onclick={() => chooseServer(server.addr)}
            >
              <span class="server-main">
                <b>{server.addr}</b>
                <span class="dim small-text">
                  {server.peers} участн. · {server.password_protected ? 'с паролем' : 'открытая'}
                </span>
              </span>
              {#if server.password_protected}<Icon name="lock" size={15} />{/if}
            </button>
          {/each}
        </div>
      {:else if scanDone}
        <div class="dim small-text">Комнаты в локальной сети не найдены.</div>
      {/if}

      {#if showManual}
        <label>
          <span class="dim">Адрес хоста (IP или IP:порт)</span>
          <input
            class="input"
            bind:value={addr}
            placeholder="192.168.1.10:7777"
            onkeydown={(e) => e.key === 'Enter' && go()}
          />
        </label>
      {/if}

      {#if $settings.recentServers.length > 0}
        <div class="section-head">
          <span class="dim">Недавние серверы</span>
          <span class="dim small-text">удаляются по ✕</span>
        </div>
        <div class="server-list">
          {#each $settings.recentServers as recent (recent.addr)}
            <div class="recent-row">
              <button
                class="server-row"
                class:selected={selectedAddr === recent.addr}
                onclick={() => chooseServer(recent.addr)}
              >
                <span class="server-main">
                  <b>{recent.addr}</b>
                  <span class="dim small-text">
                    {recent.passwordProtected ? 'с паролем' : 'без пароля или неизвестен'}
                  </span>
                </span>
                {#if recent.passwordProtected}<Icon name="lock" size={15} />{/if}
              </button>
              <button
                class="icon-btn small recent-del"
                title="Убрать из недавних"
                onclick={(e) => removeRecent(e, recent.addr)}
              >
                <Icon name="close" size={13} />
              </button>
            </div>
          {/each}
        </div>
      {/if}
    {:else}
      <label>
        <span class="dim">Порт</span>
        <input class="input" type="number" min="1" max="65535" bind:value={port} />
      </label>
    {/if}

    <label>
      <span class="dim"
        >{mode === 'join' && targetProtected ? 'Пароль комнаты' : 'Пароль (необязательно)'}</span
      >
      <span class="pw-field">
        <input
          class="input"
          type={showPassword ? 'text' : 'password'}
          bind:value={password}
          onkeydown={(e) => e.key === 'Enter' && go()}
        />
        <button
          type="button"
          class="pw-toggle"
          title={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
          aria-label={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
          onclick={() => (showPassword = !showPassword)}
        >
          <Icon name={showPassword ? 'eye-off' : 'eye'} size={16} />
        </button>
      </span>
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
    padding: 16px;
    overflow-y: auto;
  }
  .card {
    width: min(360px, 100%);
    max-height: 100%;
    overflow-y: auto;
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .head .icon-btn {
    width: 36px;
    height: 36px;
  }
  h1 {
    margin: 0;
    font-size: 20px;
  }
  label {
    display: flex;
    flex-direction: column;
    gap: 5px;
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
    padding: 7px 8px;
    border: 0;
    background: transparent;
    border-radius: 8px;
    cursor: pointer;
  }
  .tabs button.active {
    background: var(--accent);
    color: var(--accent-text);
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .small {
    width: 28px;
    height: 28px;
  }
  .spinning {
    animation: spin 1s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  .server-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-height: 190px;
    overflow-y: auto;
  }
  .server-row {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    text-align: left;
    background: var(--bg-input);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    cursor: pointer;
    color: var(--text);
  }
  .server-row:hover {
    background: var(--bg-hover);
  }
  .server-row.selected {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 12%, var(--bg-input));
  }
  .server-main {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
  }
  .small-text {
    font-size: 12px;
  }
  .recent-row {
    display: flex;
    align-items: stretch;
    gap: 6px;
  }
  .recent-row .server-row {
    flex: 1;
    min-width: 0;
  }
  .recent-del {
    flex: none;
    align-self: center;
  }
  .pw-field {
    position: relative;
    display: block;
  }
  .pw-field .input {
    padding-right: 40px;
    width: 100%;
  }
  .pw-toggle {
    position: absolute;
    right: 2px;
    top: 50%;
    transform: translateY(-50%);
    width: 32px;
    height: 32px;
    display: grid;
    place-items: center;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
  }
  .pw-toggle:hover {
    color: var(--text);
  }
</style>
