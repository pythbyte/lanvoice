<script lang="ts">
  import { onMount } from 'svelte';
  import { connect, connectP2p, updateSettings } from '../core/controller';
  import { scanLan, type DiscoveredServer } from '../core/discovery';
  import { acceptOfferCode } from '../core/p2p';
  import { settings } from '../core/settings';
  import { session } from '../core/state';
  import Icon from './Icon.svelte';
  import Logo from './Logo.svelte';
  import P2pDebug from './P2pDebug.svelte';
  import P2pWarning from './P2pWarning.svelte';

  let mode = $state<'join' | 'host' | 'code'>('join');
  let addr = $state($settings.lastAddr);
  let port = $state($settings.hostPort);
  let password = $state('');
  let showPassword = $state(false);
  let serverName = $state($settings.serverName);

  let offerInput = $state('');
  let answerCode = $state('');
  let answerForCode = $state('');
  let codeStatus = $state('');
  let codeBusy = $state(false);
  // True when the guest ICE died before the channel opened: the answer
  // code became useless, so regenerating for the same offer is allowed
  // again (a fresh guest PC + fresh credentials; the host must use the
  // newest answer code).
  let answerDead = $state(false);
  let showDebug = $state(false);
  let showP2pWarning = $state(false);
  // P2P limitations warning is shown once per visit to this screen (or
  // never, once opted out in settings) — before the answer code is
  // created, because creating it starts the guest's ~15s ICE clock.
  let p2pWarnedThisVisit = false;

  let discovered = $state<DiscoveredServer[]>([]);
  let scanning = $state(false);
  let scanDone = $state(false);
  let selectedAddr = $state('');
  let scanToken = 0;

  const busy = $derived($session.status === 'connecting' || $session.status === 'reconnecting');
  const targetAddr = $derived(selectedAddr || addr);
  const targetProtected = $derived(
    discovered.find((s) => s.addr === targetAddr)?.password_protected ?? false
  );
  // Manual IP entry is offered only when the scan found nothing.
  const showManual = $derived(mode === 'join' && scanDone && discovered.length === 0);

  const canGo = $derived(
    !busy &&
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
        if (
          !discovered.some((s) =>
            server.instance_id ? s.instance_id === server.instance_id : s.addr === server.addr
          )
        ) {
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

  async function makeAnswer() {
    if (!offerInput.trim() || codeBusy) return;
    if (!$settings.p2pWarningDismissed && !p2pWarnedThisVisit) {
      showP2pWarning = true;
      return;
    }
    await doMakeAnswer();
  }

  function confirmP2pWarning(remember: boolean) {
    p2pWarnedThisVisit = true;
    showP2pWarning = false;
    if (remember) void updateSettings({ p2pWarningDismissed: true });
    void doMakeAnswer();
  }

  function cancelP2pWarning() {
    showP2pWarning = false;
    codeStatus = 'Создание ответного кода отменено';
  }

  async function doMakeAnswer() {
    if (!offerInput.trim() || codeBusy) return;
    // Regenerating an answer for the same offer closes the previous guest
    // PC, which would strand the answer the host already applied — unless
    // that ICE already died (answerDead), in which case a fresh answer is
    // the only way forward and the host must use the newest code.
    if (answerCode && offerInput.trim() === answerForCode && !answerDead) {
      codeStatus = 'Ответный код для этого приглашения уже создан — отправьте его хосту';
      return;
    }
    codeBusy = true;
    answerDead = false;
    codeStatus = 'Создание ответного кода… (сбор ICE-кандидатов через STUN)';
    try {
      const { answerCode: code, opened } = await acceptOfferCode(offerInput);
      answerCode = code;
      answerForCode = offerInput.trim();
      codeStatus =
        'Отправьте ответный код другу и попросите сразу принять его: ICE даёт на это лишь ~15 секунд, потом соединение упадёт — тогда нажмите «Создать ответный код» ещё раз и пришлите хосту новый код…';
      void opened
        .then(() => connectP2p($settings.name, password))
        .catch(() => {
          answerDead = true;
          codeStatus =
            'P2P-соединение не состоялось (ICE-таймаут): нажмите «Создать ответный код» ещё раз и пришлите хосту новый код (или попросите хоста выпустить новое приглашение)';
        });
    } catch (e) {
      codeStatus = `Ошибка: ${String(e)}`;
    } finally {
      codeBusy = false;
    }
  }

  async function go() {
    if (mode === 'code' || !canGo) return;
    const target = mode === 'host' ? addr.trim() : targetAddr.trim();
    addr = target;
    await updateSettings({
      lastAddr: target,
      hostPort: port,
      serverName: mode === 'host' ? serverName.trim() : $settings.serverName
    });
    await connect({
      addr: target,
      name: $settings.name,
      password,
      host: mode === 'host',
      port,
      serverName: mode === 'host' ? serverName : ''
    });
  }
</script>

<div class="screen">
  <div class="card panel">
    <div class="head">
      <div class="brand">
        <Logo height={28} animated />
        <h1>LanVoice</h1>
      </div>
    </div>

    <div class="tabs">
      <button class:active={mode === 'join'} onclick={() => (mode = 'join')}>Подключиться</button>
      <button class:active={mode === 'host'} onclick={() => (mode = 'host')}>Создать</button>
      <button class:active={mode === 'code'} onclick={() => (mode = 'code')}>P2P</button>
    </div>

    {#if mode === 'join'}
      <div class="section-head">
        <span class="dim">Серверы</span>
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
                <b>{server.name || server.addr}</b>
                <span class="dim small-text">
                  {server.addr} · {server.peers} участн. · {server.password_protected
                    ? 'с паролем'
                    : 'без пароля'}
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
    {:else if mode === 'code'}
      <label>
        <span class="dim">Код приглашения от друга</span>
        <textarea
          class="input code-box"
          bind:value={offerInput}
          rows="4"
          placeholder="Вставьте код от хоста сюда"
        ></textarea>
      </label>
      <div>
        <button
          class="btn small primary"
          disabled={codeBusy || !offerInput.trim() || (!!answerCode && offerInput === answerForCode && !answerDead)}
          onclick={() => void makeAnswer()}
        >
          Создать ответный код
        </button>
        <button class="btn small" onclick={() => (showDebug = true)}>Диагностика</button>
      </div>
      {#if answerCode}
        <label>
          <span class="dim">Ответный код (отправьте другу)</span>
          <textarea class="input code-box" readonly rows="4" value={answerCode}></textarea>
        </label>
        <div>
          <button
            class="btn small"
            onclick={() => void navigator.clipboard.writeText(answerCode).catch(() => undefined)}
          >
            Копировать ответный код
          </button>
        </div>
      {/if}
      {#if codeStatus}
        <div class="dim small-text">{codeStatus}</div>
      {/if}
    {:else}
      <label>
        <span class="dim">Название комнаты</span>
        <input
          class="input"
          bind:value={serverName}
          maxlength="48"
          placeholder="Например, Игровая (видно в поиске серверов)"
        />
      </label>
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

    {#if mode !== 'code'}
      <button class="btn primary" disabled={!canGo} onclick={go}>
        {busy ? 'Подключение…' : mode === 'host' ? 'Создать и войти' : 'Войти'}
      </button>
    {/if}
  </div>

  {#if showDebug}
    <P2pDebug onclose={() => (showDebug = false)} />
  {/if}

  {#if showP2pWarning}
    <P2pWarning onconfirm={confirmP2pWarning} oncancel={cancelP2pWarning} />
  {/if}
</div>

<style>
  .screen {
    height: 100%;
    display: flex;
    justify-content: center;
    padding: 16px;
    overflow-y: auto;
  }
  .card {
    /* margin:auto centers when it fits and scrolls from the top (no
       clipped/overlapping content) when the window is too short. */
    margin: auto 0;
    width: min(360px, 100%);
    max-height: 100%;
    overflow-y: auto;
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .head {
    /* 36px side columns keep the brand block exactly centred. */
    display: grid;
    grid-template-columns: 36px minmax(0, 1fr) 36px;
    align-items: start;
  }
  .brand {
    grid-column: 2;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    min-width: 0;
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
  .code-box {
    font-family: ui-monospace, Consolas, monospace;
    font-size: 11px;
    color: var(--text);
    word-break: break-all;
    resize: vertical;
  }
  .tabs {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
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
    font-size: 12px;
    line-height: 1.15;
    min-height: 34px;
    display: flex;
    align-items: center;
    justify-content: center;
    white-space: nowrap;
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
  /* Only the rescan icon button in the section head: a bare `.small`
     here would also crush every `.btn.small` in this component. */
  .section-head .icon-btn {
    width: 28px;
    height: 28px;
    flex: none;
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
  .pw-field {
    position: relative;
    display: block;
  }
  .pw-field .input {
    padding-right: 40px;
    width: 100%;
  }
  /* Hide WebView2/Edge's built-in password reveal — ours is the toggle. */
  .pw-field input::-ms-reveal,
  .pw-field input::-webkit-credentials-auto-fill-button {
    display: none !important;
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
