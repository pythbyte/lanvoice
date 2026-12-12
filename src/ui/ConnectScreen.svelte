<script lang="ts">
  import { cubicOut } from 'svelte/easing';
  import { fly, slide } from 'svelte/transition';
  import { ms } from './motion';
  import { onMount, tick, untrack } from 'svelte';
  import { connect, connectP2p, updateSettings } from '../core/controller';
  import { scanLan, type DiscoveredServer } from '../core/discovery';
  import { settings } from '../core/settings';
  import { debugKeyPresent } from '../core/debug';
  import {
    LOCAL_ONLY_MESSAGE,
    cancelRoomProbes,
    joinRoom,
    listPublicRooms,
    normalizeRoomCode,
    probeRoomPing,
    type PublicRoom
  } from '../core/signaling';
  import { countryDisplayName, countryFlagEmoji, countryFlagUrl } from '../core/safe';
  import { pendingInvite, session } from '../core/state';
  import Icon from './Icon.svelte';
  import Logo from './Logo.svelte';
  import P2pDebug from './P2pDebug.svelte';

  let mode = $state<'join' | 'host' | 'remote'>('join');
  let addr = $state($settings.lastAddr);
  let port = $state($settings.hostPort);
  let password = $state('');
  let showPassword = $state(false);
  let serverName = $state($settings.serverName);

  let roomCode = $state('');
  let codeStatus = $state('');
  let codeError = $state('');
  let codeBusy = $state(false);
  let showDebug = $state(false);
  let inviteCode = $state<string | null>(null);

  let discovered = $state<DiscoveredServer[]>([]);
  let onlineRooms = $state<PublicRoom[]>([]);
  // Measured host round-trips (ms) keyed by room code, filled in
  // asynchronously by hidden ICE probes after the listing loads.
  let onlinePings = $state<Record<string, number>>({});
  // Country codes whose flag image failed to load (offline/CDN down):
  // those rows fall back to the regional-indicator emoji text.
  let flagImgFailed = $state<Record<string, boolean>>({});
  let serverQuery = $state('');
  let serverSearchOpen = $state(false);
  let searchInput = $state<HTMLInputElement>();
  // null = follow the empty-scan fallback; the toggle next to rescan
  // sets an explicit true/false that wins over it.
  let manualOverride = $state<boolean | null>(null);
  let manualInput = $state<HTMLInputElement>();
  let scanning = $state(false);
  let scanDone = $state(false);
  let selectedAddr = $state('');
  let selectedOnlineCode = $state('');
  let scanToken = 0;
  // Set when the server itself demanded a password (a `Denied` with
  // "Неверный пароль"): until then the password field stays hidden
  // unless the selected room is known to be protected.
  let passwordPrompt = $state(false);
  let pwInput = $state<HTMLInputElement | null>(null);

  const busy = $derived($session.status === 'connecting' || $session.status === 'reconnecting');
  const targetAddr = $derived(selectedAddr || addr);
  const selectedLan = $derived(discovered.find((s) => s.addr === selectedAddr));
  const selectedOnline = $derived(onlineRooms.find((r) => r.code === selectedOnlineCode));
  const remoteRoom = $derived(
    mode === 'remote'
      ? onlineRooms.find((r) => r.code === normalizeRoomCode(roomCode))
      : undefined
  );
  const selectedProtected = $derived(
    selectedLan?.password_protected ??
      selectedOnline?.password_protected ??
      remoteRoom?.password_protected ??
      false
  );
  const needsPassword = $derived(selectedProtected || passwordPrompt);
  // The password field is shown only when a password is actually
  // required to join — or, on the host tab, to set one for the new room.
  const showPasswordField = $derived(mode === 'host' || needsPassword);
  // With many rooms found, a name search appears above the list; it
  // filters both the LAN and the online entries (address/code also match,
  // so a room can be found by what is shown under its name too).
  const showServerSearch = $derived(discovered.length + onlineRooms.length > 10);
  const filteredDiscovered = $derived.by(() => {
    const q = serverQuery.trim().toLowerCase();
    return q
      ? discovered.filter(
          (s) => s.name.toLowerCase().includes(q) || s.addr.toLowerCase().includes(q)
        )
      : discovered;
  });
  const filteredOnlineRooms = $derived.by(() => {
    const q = serverQuery.trim().toLowerCase();
    return q
      ? onlineRooms.filter(
          (r) => r.name.toLowerCase().includes(q) || r.code.toLowerCase().includes(q)
        )
      : onlineRooms;
  });

  // Manual IP entry: by default offered only when the scan found nothing
  // at all, but the toggle button next to rescan can force it open/closed
  // at any time (explicit override wins over the empty-scan fallback) —
  // otherwise a found server would make manual entry unreachable.
  const showManual = $derived(
    mode === 'join' &&
      (manualOverride ?? (scanDone && discovered.length === 0 && onlineRooms.length === 0))
  );

  const canGo = $derived(
    !busy &&
      !codeBusy &&
      (mode === 'host' ||
        ((selectedAddr !== '' || selectedOnlineCode !== '' || showManual) &&
          (selectedOnlineCode !== '' || targetAddr.trim().length > 0) &&
          !(needsPassword && password.length === 0)))
  );

  // A password denial surfaces through the session error: reveal the
  // password field (and focus it) so the user can retry with one.
  $effect(() => {
    if (($session.error ?? '').toLowerCase().includes('пароль')) passwordPrompt = true;
  });
  $effect(() => {
    if (showPasswordField && passwordPrompt) pwInput?.focus();
  });
  $effect(() => {
    if (serverSearchOpen) searchInput?.focus();
  });

  function toggleServerSearch() {
    serverSearchOpen = !serverSearchOpen;
    if (!serverSearchOpen) serverQuery = '';
  }

  async function toggleManual() {
    manualOverride = !showManual;
    if (manualOverride) {
      // Opening manual entry is a target switch: clear any LAN/online
      // selection so it cannot shadow the typed IP (selectedAddr wins
      // over addr in targetAddr; an online code hijacks go()). The LAN
      // address itself stays in the field (chooseServer copied it there).
      selectedAddr = '';
      selectedOnlineCode = '';
      clearPasswordPrompt();
      await tick();
      manualInput?.focus();
    }
  }

  function onManualInput() {
    // Typing a manual address deselects whatever the list had chosen.
    selectedAddr = '';
    selectedOnlineCode = '';
    clearPasswordPrompt();
  }

  // Same thresholds/colors as the in-room ping (ChannelTree).
  function pingClass(ms: number): string {
    if (ms > 150) return 'bad';
    if (ms > 80) return 'warn';
    return 'ok';
  }

  // Measure each listed online host's round-trip with a hidden ICE
  // probe (see probeRoomPing), at most 3 concurrently and only the
  // first few rooms: probing the whole public listing would hammer
  // hosts and the viewer's own connection cap. Results land in
  // `onlinePings` as they arrive; a stale scan token (rescan / real
  // join via cancelRoomProbes) stops the remaining probes.
  const MAX_PING_PROBES = 10;
  async function probeOnlinePings(rooms: PublicRoom[], token: number) {
    const targets = rooms.slice(0, MAX_PING_PROBES);
    let next = 0;
    const worker = async () => {
      while (next < targets.length) {
        if (token !== scanToken) return;
        const room = targets[next++];
        const ms = await probeRoomPing(room.code);
        if (ms !== null && token === scanToken) {
          onlinePings = { ...onlinePings, [room.code]: ms };
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(3, targets.length) }, () => worker())
    );
  }

  async function runScan() {
    const token = ++scanToken;
    cancelRoomProbes();
    scanning = true;
    scanDone = false;
    discovered = [];
    onlineRooms = [];
    onlinePings = {};
    flagImgFailed = {};
    selectedAddr = '';
    selectedOnlineCode = '';
    passwordPrompt = false;
    password = '';
    serverQuery = '';
    serverSearchOpen = false;
    // Public online rooms are fetched in parallel with the LAN scan;
    // listPublicRooms never throws (older/unreachable signaling server
    // simply yields no rooms).
    const onlinePromise = listPublicRooms().then((rooms) => {
      if (token === scanToken) {
        onlineRooms = rooms;
        void probeOnlinePings(rooms, token);
      }
    });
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
    }
    await onlinePromise;
    if (token === scanToken) {
      scanning = false;
      scanDone = true;
    }
  }

  onMount(() => {
    void runScan();
  });

  function switchMode(next: typeof mode) {
    if (next === mode) return;
    mode = next;
    passwordPrompt = false;
    password = '';
    // Errors belong to the tab that produced them: drop the by-code
    // status/error and the LAN session error instead of carrying them
    // across tabs (the error blocks below are also scoped by mode).
    codeError = '';
    codeStatus = '';
    serverQuery = '';
    serverSearchOpen = false;
    manualOverride = null;
    session.update((s) => (s.error ? { ...s, error: null } : s));
  }

  function clearPasswordPrompt() {
    passwordPrompt = false;
    password = '';
  }

  function chooseServer(serverAddr: string) {
    const changed = selectedOnlineCode !== '' || selectedAddr !== serverAddr;
    selectedAddr = serverAddr;
    selectedOnlineCode = '';
    addr = serverAddr;
    if (changed) clearPasswordPrompt();
  }

  function chooseOnline(code: string) {
    const changed = selectedAddr !== '' || selectedOnlineCode !== code;
    selectedOnlineCode = code;
    selectedAddr = '';
    if (changed) clearPasswordPrompt();
  }

  async function joinByCode(codeOverride?: string) {
    const code = codeOverride ?? roomCode;
    if (codeBusy || !code.trim() || busy) return;
    // Probes to this (and other) hosts are superseded by the real join.
    cancelRoomProbes();
    if (needsPassword && password.length === 0) return;
    codeBusy = true;
    codeError = '';
    codeStatus = 'Подключаемся…';
    try {
      await joinRoom(code, (s) => (codeStatus = s));
      codeStatus = 'Входим в комнату…';
      await connectP2p($settings.name, password);
      codeStatus = '';
    } catch (e) {
      codeStatus = '';
      codeError = e instanceof Error ? e.message : String(e);
    } finally {
      codeBusy = false;
    }
  }

  let consumedInviteNonce = 0;
  $effect(() => {
    const pending = $pendingInvite;
    if (!pending || pending.nonce === consumedInviteNonce) return;
    consumedInviteNonce = pending.nonce;
    untrack(() => {
      pendingInvite.set(null);
      if ($settings.localNetworkOnly) {
        mode = 'remote';
        codeError = LOCAL_ONLY_MESSAGE;
        return;
      }
      inviteCode = normalizeRoomCode(pending.code);
    });
  });

  function acceptInvite() {
    const code = inviteCode;
    if (!code) return;
    inviteCode = null;
    mode = 'remote';
    roomCode = code;
    clearPasswordPrompt();
    void joinByCode(code);
  }

  function declineInvite() {
    inviteCode = null;
  }

  async function go() {
    if (mode === 'remote' || !canGo) return;
    cancelRoomProbes();
    // A selected public online room joins by code, not by LAN address.
    if (mode === 'join' && selectedOnlineCode) {
      await joinByCode(selectedOnlineCode);
      return;
    }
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

    {#if inviteCode}
      <div class="invite-confirm" role="alertdialog" aria-label="Приглашение в комнату" transition:slide={{ duration: ms(200), easing: cubicOut }}>
        <span class="dim small-text">Вас приглашают в онлайн-комнату</span>
        <span class="invite-code">{inviteCode}</span>
        <span class="dim small-text">
          После входа включится ваш микрофон, а участники увидят ваш IP-адрес. Заходите, только если
          доверяете тому, кто прислал ссылку.
        </span>
        <div class="invite-actions">
          <button class="btn primary" disabled={codeBusy || busy} onclick={acceptInvite}>Войти</button>
          <button class="btn" onclick={declineInvite}>Отмена</button>
        </div>
      </div>
    {/if}

    <div class="tabs" style:--tab-i={mode === 'join' ? 0 : mode === 'host' ? 1 : 2}>
      <button class:active={mode === 'join'} onclick={() => switchMode('join')}>Подключиться</button>
      <button class:active={mode === 'host'} onclick={() => switchMode('host')}>Создать</button>
      <button class:active={mode === 'remote'} onclick={() => switchMode('remote')}>Онлайн</button>
    </div>

    {#key mode}
    <div class="pane">
    {#if mode === 'join'}
      <div class="section-head">
        <span class="dim">Серверы</span>
        <div class="head-actions">
          {#if showServerSearch}
            <input
              class="input search-input"
              class:open={serverSearchOpen}
              bind:this={searchInput}
              bind:value={serverQuery}
              tabindex={serverSearchOpen ? 0 : -1}
              aria-hidden={!serverSearchOpen}
              placeholder="Поиск по имени сервера…"
              autocomplete="off"
              spellcheck="false"
            />
            <button
              class="icon-btn small"
              class:active={serverSearchOpen}
              title="Поиск по имени сервера"
              aria-label="Поиск по имени сервера"
              aria-expanded={serverSearchOpen}
              onclick={toggleServerSearch}
            >
              <Icon name="search" size={15} />
            </button>
          {/if}
          <button
            class="icon-btn small"
            class:active={showManual}
            title={showManual ? 'Скрыть ввод адреса вручную' : 'Ввести адрес вручную'}
            aria-label={showManual ? 'Скрыть ввод адреса вручную' : 'Ввести адрес вручную'}
            aria-expanded={showManual}
            onclick={() => void toggleManual()}
          >
            <Icon name="keyboard" size={15} />
          </button>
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
      </div>

      {#if scanning && discovered.length === 0 && onlineRooms.length === 0}
        <div class="dim small-text">Поиск серверов…</div>
      {/if}

      {#if discovered.length > 0 || onlineRooms.length > 0}
        <div class="server-list">
          {#each filteredDiscovered as server, i (server.addr)}
            <button
              in:fly={{ y: 10, duration: ms(260), delay: ms(Math.min(i, 8) * 45), easing: cubicOut }}
              class="server-row"
              class:selected={selectedAddr === server.addr}
              onclick={() => chooseServer(server.addr)}
            >
              <span class="server-main">
                <b title={server.name || server.addr}>{server.name || server.addr}</b>
                <span class="dim small-text">{server.addr} · {server.peers} участн.</span>
              </span>
              <span class="server-row-icons">
                {#if typeof server.ping_ms === 'number'}<span
                    class="ping {pingClass(server.ping_ms)}"
                    title="Пинг до хоста"><span class="dot"></span>{Math.round(
                      server.ping_ms
                    )} мс</span
                  >{/if}
                {#if server.password_protected}<Icon name="lock" size={15} />{/if}
              </span>
            </button>
          {/each}
          {#each filteredOnlineRooms as room, i (`online:${room.code}`)}
            <button
              in:fly={{
                y: 10,
                duration: ms(260),
                delay: ms(Math.min(filteredDiscovered.length + i, 8) * 45),
                easing: cubicOut
              }}
              class="server-row"
              class:selected={selectedOnlineCode === room.code}
              onclick={() => chooseOnline(room.code)}
            >
              <span class="server-main">
                <span class="server-title">
                  {#if countryFlagUrl(room.country_code)}
                    {@const flagName = countryDisplayName(room.country_code)}
                    {#if flagImgFailed[room.country_code]}
                      <span class="flag" title={flagName} aria-label={flagName}
                        >{countryFlagEmoji(room.country_code)}</span
                      >
                    {:else}
                      <img
                        class="flag-img"
                        src={countryFlagUrl(room.country_code)}
                        alt={flagName}
                        title={flagName}
                        width="18"
                        height="14"
                        loading="lazy"
                        onerror={() =>
                          (flagImgFailed = {
                            ...flagImgFailed,
                            [room.country_code]: true
                          })}
                      />
                    {/if}
                  {/if}
                  <b title={room.name || room.code}>{room.name || room.code}</b>
                </span>
                <span class="dim small-text">{room.version ? `v${room.version}` : `${room.code}`} · {room.peers} участн.</span>
              </span>
              <span class="server-row-icons">
                {#if typeof onlinePings[room.code] === 'number'}<span
                    class="ping {pingClass(onlinePings[room.code])}"
                    title="Пинг до хоста"><span class="dot"></span>{Math.round(
                      onlinePings[room.code]
                    )} мс</span
                  >{/if}
                <Icon name="globe" size={15} />
                {#if room.password_protected}<Icon name="lock" size={15} />{/if}
              </span>
            </button>
          {/each}
        </div>
        {#if serverQuery.trim() && filteredDiscovered.length + filteredOnlineRooms.length === 0}
          <div class="dim small-text">Ничего не найдено по запросу «{serverQuery.trim()}».</div>
        {/if}
      {:else if scanDone}
        <div class="dim small-text">Серверы не найдены.</div>
      {/if}

      {#if showManual}
        <label transition:slide={{ duration: ms(200), easing: cubicOut }}>
          <span class="dim">Адрес хоста (IP или IP:порт)</span>
          <input
            class="input"
            bind:this={manualInput}
            bind:value={addr}
            placeholder="192.168.1.10:7777"
            autocomplete="off"
            spellcheck="false"
            oninput={onManualInput}
            onkeydown={(e) => e.key === 'Enter' && go()}
          />
        </label>
      {/if}
    {:else if mode === 'remote' && $settings.localNetworkOnly}
      <div class="dim small-text">
        Включён режим «только локальная сеть»: онлайн-комнаты по коду отключены. Чтобы войти по коду,
        выключите режим в Настройки → Сеть.
      </div>
    {:else if mode === 'remote'}
      <label>
        <span class="dim">Код комнаты</span>
        <input
          class="input code-input"
          bind:value={roomCode}
          maxlength="12"
          placeholder="K7QX-9M2P"
          autocomplete="off"
          spellcheck="false"
          oninput={clearPasswordPrompt}
          onkeydown={(e) => e.key === 'Enter' && void joinByCode()}
        />
      </label>
      <div class="dim small-text">
        Чтобы пригласить друзей самому, создайте комнату на вкладке «Создать» и нажмите «Пригласить
        друга» внутри комнаты.
      </div>
      {#if $debugKeyPresent && $settings.developerMode}
        <div>
          <button class="btn small" onclick={() => (showDebug = true)}>Диагностика</button>
        </div>
      {/if}
    {:else}
      <label>
        <span class="dim">Название комнаты</span>
        <input
          class="input"
          bind:value={serverName}
          maxlength="48"
          placeholder="Например, «Игровая»"
        />
      </label>
      <label>
        <span class="dim">Порт</span>
        <input class="input" type="number" min="1" max="65535" bind:value={port} />
      </label>
    {/if}
    </div>
    {/key}

    {#if mode === 'remote' && codeStatus}
      <div class="dim small-text" transition:slide={{ duration: ms(200), easing: cubicOut }}>{codeStatus}</div>
    {/if}
    {#if mode === 'remote' && codeError}
      <div class="error" transition:slide={{ duration: ms(200), easing: cubicOut }}>{codeError}</div>
      <div class="dim small-text">
        Если соединение не устанавливается из мобильного интернета или из-за строгого NAT, может
        понадобиться TURN-сервер (Настройки → Сеть).
      </div>
    {/if}

    {#if showPasswordField}
      <label transition:slide={{ duration: ms(200), easing: cubicOut }}>
        <span class="dim"
          >{mode === 'host' ? 'Пароль (необязательно)' : 'Пароль комнаты'}</span
        >
        <span class="pw-field">
          <input
            class="input"
            type={showPassword ? 'text' : 'password'}
            bind:this={pwInput}
            bind:value={password}
            placeholder={passwordPrompt && !selectedProtected ? 'Сервер требует пароль' : undefined}
            onkeydown={(e) => e.key === 'Enter' && (mode === 'remote' ? void joinByCode() : go())}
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
    {/if}

    {#if mode !== 'remote' && $session.error}
      <div class="error" transition:slide={{ duration: ms(200), easing: cubicOut }}>{$session.error}</div>
    {/if}

    {#if mode === 'remote' && $settings.localNetworkOnly}
      <span></span>
    {:else if mode === 'remote'}
      <button
        class="btn primary"
        disabled={codeBusy ||
          busy ||
          !roomCode.trim() ||
          (needsPassword && password.length === 0)}
        onclick={() => void joinByCode()}
      >
        {#if codeBusy || busy}<span class="btn-spin" aria-hidden="true"></span>{/if}{codeBusy || busy ? 'Подключение…' : 'Подключиться'}
      </button>
    {:else}
      <button class="btn primary" disabled={!canGo} onclick={go}>
        {#if busy || codeBusy}<span class="btn-spin" aria-hidden="true"></span>{/if}{busy || codeBusy ? 'Подключение…' : mode === 'host' ? 'Создать и войти' : 'Войти'}
      </button>
    {/if}
  </div>

  {#if showDebug && $debugKeyPresent && $settings.developerMode}
    <P2pDebug onclose={() => (showDebug = false)} />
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
  .code-input {
    font-family: ui-monospace, Consolas, monospace;
    font-size: 18px;
    letter-spacing: 3px;
    text-align: center;
    text-transform: uppercase;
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
  .head-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  /* Inline search field expanding leftwards from the search button
     instead of a full-width row under the header. Closed = collapsed
     to zero width (the negative margin cancels the flex gap). */
  .search-input {
    flex: none;
    height: 28px;
    width: 0;
    padding: 4px 0;
    border-width: 0;
    opacity: 0;
    font-size: 13px;
    margin-right: -8px;
    pointer-events: none;
    transition:
      width 0.25s var(--ease-out),
      padding 0.25s var(--ease-out),
      margin-right 0.25s var(--ease-out),
      opacity 0.18s ease;
  }
  .search-input.open {
    width: min(180px, 38vw);
    padding: 4px 10px;
    border-width: 1px;
    opacity: 1;
    margin-right: 0;
    pointer-events: auto;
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
    /* Список только вертикальный: без clip длинное содержимое/трансформы
       строк включали бы и горизонтальную полосу прокрутки. */
    overflow-x: clip;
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
  .server-title {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  /* Both rows: a long server name (or address/code line) must ellipsize
     inside the shrinking .server-main instead of overflowing the row.
     `min-width: 0` overrides the flex automatic minimum size. */
  .server-main b {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .server-main .small-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .flag {
    flex: none;
    font-size: 14px;
    line-height: 1;
  }
  .flag-img {
    flex: none;
    width: 18px;
    height: 14px;
    object-fit: cover;
    border-radius: 2px;
    outline: 1px solid rgb(0 0 0 / 0.18);
    outline-offset: -1px;
  }
  .ping {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .ping .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }
  .ping.ok {
    color: var(--ok);
  }
  .ping.warn {
    color: var(--accent);
  }
  .ping.bad {
    color: var(--danger);
  }
  .server-row-icons {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .small-text {
    font-size: 12px;
  }
  .invite-confirm {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    background: color-mix(in srgb, var(--accent) 12%, var(--bg-input));
    border: 1px solid var(--accent);
    border-radius: var(--radius);
  }
  .invite-code {
    font-size: 22px;
    font-weight: 700;
    letter-spacing: 3px;
  }
  .invite-actions {
    display: flex;
    gap: 8px;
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
  .tabs {
    position: relative;
  }
  .tabs::before {
    content: '';
    position: absolute;
    top: 4px;
    bottom: 4px;
    left: 4px;
    width: calc((100% - 20px) / 3);
    border-radius: 8px;
    background: var(--accent);
    transform: translateX(calc(var(--tab-i, 0) * (100% + 6px)));
    transition: transform 0.36s var(--ease-spring);
  }
  .tabs button {
    position: relative;
    transition: color 0.22s ease;
  }
  .tabs button.active {
    background: transparent;
  }
  .tabs button:not(.active):hover {
    color: var(--text);
  }
  .pane {
    display: flex;
    flex-direction: column;
    gap: 12px;
    animation: lv-rise-in 0.3s var(--ease-out) backwards;
  }
  .btn-spin {
    flex: none;
    width: 14px;
    height: 14px;
    border: 2px solid currentColor;
    border-right-color: transparent;
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }
  .server-row {
    transition:
      background-color 0.16s ease,
      border-color 0.16s ease,
      box-shadow 0.16s var(--ease-out);
  }
  .server-row:hover {
    /* Раньше тут был translateX(2px): строка на всю ширину уезжала за
       правый край .server-list, от чего появлялась горизонтальная полоса
       прокрутки, а правый край строки обрезался. Акцентная полоса слева
       через inset-тень даёт тот же отклик без сдвига и без overflow. */
    box-shadow: inset 3px 0 0 var(--accent);
  }
</style>
