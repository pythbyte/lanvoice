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
  import RoomIconPicker from './RoomIconPicker.svelte';
  import { roomCodeFromEntry } from '../core/roomUi';
  import { pendingInvite, recentRooms, session } from '../core/state';
  import Icon from './Icon.svelte';
  import RoomMark from './RoomMark.svelte';
  import P2pDebug from './P2pDebug.svelte';

  let mode = $state<'join' | 'host'>('join');
  // Deliberately not persisted: the join field always starts empty
  // (the in-memory recent-rooms list below is the way back to a
  // previous address, not a prefilled input).
  let addr = $state('');
  let port = $state($settings.hostPort);
  let password = $state('');
  let showPassword = $state(false);
  let roomIcon = $state($settings.roomIcon);
  let serverName = $state($settings.serverName);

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
  let serverQuery = $state('');
  let serverSearchOpen = $state(false);
  let searchInput = $state<HTMLInputElement>();
  let scanning = $state(false);
  let scanDone = $state(false);
  let scanToken = 0;
  // Set when the server itself demanded a password (a `Denied` with
  // "Неверный пароль"): until then the password field stays hidden
  // unless the selected room is known to be protected.
  let passwordPrompt = $state(false);
  let pwInput = $state<HTMLInputElement | null>(null);

  const busy = $derived($session.status === 'connecting' || $session.status === 'reconnecting');
  const targetAddr = $derived(addr.trim());
  const roomCode = $derived(roomCodeFromEntry(targetAddr));
  const ambiguousHost = $derived(roomCode && /^[a-z0-9-]+$/i.test(targetAddr) &&
    !onlineRooms.some((s) => s.code === roomCode));
  const selectedLan = $derived(discovered.find((s) => s.addr === targetAddr));
  const selectedOnline = $derived(onlineRooms.find((s) => s.code === roomCode));
  const recent = $derived($recentRooms.filter((r) =>
    !(r.online && $settings.localNetworkOnly) &&
    !discovered.some((s) => s.addr === r.address) && !onlineRooms.some((s) => s.code === r.address)
  ));
  const selectedRecent = $derived(recent.find((r) => r.address === (roomCode || targetAddr)));
  const selectedProtected = $derived(mode === 'join' &&
    (selectedLan?.password_protected ?? selectedOnline?.password_protected ?? selectedRecent?.protected ?? false));
  const selectedName = $derived(selectedLan?.name || selectedOnline?.name || selectedRecent?.name);
  const invalidCode = $derived(/\/join\//i.test(targetAddr) && !roomCode);
  const needsPassword = $derived(selectedProtected || passwordPrompt);
  // The password field is shown only when a password is actually
  // required to join — or, on the host tab, to set one for the new room.
  const showPasswordField = $derived(mode === 'host' || needsPassword);
  // With many rooms found, a name search appears above the list; it
  // filters both the LAN and the online entries (address/code also match,
  // so a room can be found by what is shown under its name too).
  const showServerSearch = $derived(discovered.length + onlineRooms.length + recent.length > 10);
  const filteredRecent = $derived(recent.filter((r) =>
    (r.name + ' ' + r.address).toLowerCase().includes(serverQuery.trim().toLowerCase())
  ));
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

  const canGo = $derived(!busy && !codeBusy && (mode === 'host'
    ? Number.isInteger(port) && port > 0 && port <= 65535
    : !!targetAddr && !invalidCode && !(roomCode && $settings.localNetworkOnly) &&
      (!needsPassword || password.length > 0)));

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
    return () => {
      scanToken++;
      cancelRoomProbes();
    };
  });

  function clearPasswordPrompt() {
    passwordPrompt = false;
    password = '';
    showPassword = false;
    codeStatus = '';
    codeError = '';
    if ($session.error) session.update((s) => ({ ...s, error: null }));
  }

  function switchMode(next: typeof mode) {
    if (next === mode || busy || codeBusy) return;
    mode = next;
    serverQuery = '';
    serverSearchOpen = false;
    clearPasswordPrompt();
  }

  function choose(value: string) {
    if (busy || codeBusy) return;
    if (value !== addr) clearPasswordPrompt();
    addr = value;
  }

  async function joinByCode(code: string) {
    if (codeBusy || busy || $settings.localNetworkOnly) return;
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
        switchMode('join');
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
    switchMode('join');
    clearPasswordPrompt();
    addr = code;
    void tick().then(() => needsPassword ? pwInput?.focus() : go());
  }

  function declineInvite() {
    inviteCode = null;
  }

  async function go() {
    if (!canGo) return;
    cancelRoomProbes();
    if ($session.error) session.update((s) => ({ ...s, error: null }));
    if (mode === 'join' && roomCode) {
      await joinByCode(roomCode);
      return;
    }
    // Hosting ignores the join address (the controller connects to the
    // embedded server on 127.0.0.1:<port>), so only a join target is
    // passed along — and, like the field above, it is not persisted.
    const target = mode === 'host' ? '' : targetAddr;
    await updateSettings({
      roomIcon: mode === 'host' ? roomIcon : $settings.roomIcon,
      hostPort: mode === 'host' ? port : $settings.hostPort,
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
    <div class="win-scroll stack">
    <h1>{mode === 'join' ? 'Куда подключиться?' : 'Создать комнату'}</h1>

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

    <div class="tabs" style:--tab-i={mode === 'join' ? 0 : 1}>
      <button class:active={mode === 'join'} disabled={busy || codeBusy} onclick={() => switchMode('join')}>Войти</button>
      <button class:active={mode === 'host'} disabled={busy || codeBusy} onclick={() => switchMode('host')}>Создать</button>
    </div>

    {#key mode}
    <div class="pane">
    {#if mode === 'join'}
      <label>
        <span class="entry-label dim">
          {$settings.localNetworkOnly ? 'IP-адрес сервера' : 'Код комнаты, ссылка или IP-адрес'}
          {#if targetAddr}<b>{roomCode ? 'P2P' : 'Адрес'}</b>{/if}
        </span>
        <span class="destination">
          <input class="input" bind:value={addr} disabled={busy || codeBusy}
            aria-label={$settings.localNetworkOnly ? 'IP-адрес сервера' : 'Код комнаты, ссылка или IP-адрес'}
            autocomplete="off" spellcheck="false" oninput={clearPasswordPrompt}
            onkeydown={(e) => e.key === 'Enter' && !e.isComposing && go()} />
          {#if !addr}
            <span class="examples" aria-hidden="true">
              {#if $settings.localNetworkOnly}
                <span>192.168.1.10:7777</span>
              {:else}
                <span class="code-example">K7QX-9M2P</span>
                <span class="address-example">192.168.1.10:7777</span>
              {/if}
            </span>
          {/if}
        </span>
      </label>
      {#if ambiguousHost}
        <button class="as-host" disabled={busy || codeBusy} onclick={() => choose(targetAddr + ':7777')}>
          Это имя компьютера? Использовать адрес {targetAddr}:7777
        </button>
      {/if}
      {#if roomCode && $settings.localNetworkOnly}
        <div class="error small-text">{LOCAL_ONLY_MESSAGE}</div>
      {:else if invalidCode}
        <div class="error small-text">Проверьте ссылку. Код комнаты состоит из восьми букв и цифр.</div>
      {:else if roomCode}
        <div class="dim small-text">При входе по коду участники увидят ваш IP-адрес.</div>
      {/if}
      <div class="section-head">
        <span class="dim">{recent.length ? 'Недавние и доступные' : 'Доступные комнаты'}</span>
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
            class:spinning={scanning}
            title="Повторить сканирование"
            disabled={scanning || busy || codeBusy}
            onclick={() => void runScan()}
          >
            <Icon name="refresh" size={15} />
          </button>
        </div>
      </div>

      {#if scanning && discovered.length === 0 && onlineRooms.length === 0}
        <div class="dim small-text">Поиск серверов…</div>
      {/if}

      {#if discovered.length > 0 || onlineRooms.length > 0 || recent.length > 0}
        <div class="server-list">
          {#each filteredRecent as r (r.address)}
            <button class="server-row" class:selected={r.address === (roomCode || targetAddr)}
              disabled={busy || codeBusy} onclick={() => choose(r.address)}>
              <RoomMark icon={r.icon} hue={r.online ? 0 : -85} />
              <span class="server-main"><b>{r.name}</b><span class="dim small-text">Недавно · {r.address}</span></span>
              {#if r.protected}<Icon name="lock" size={15} />{/if}
            </button>
          {/each}
          {#each filteredDiscovered as server, i (server.addr)}
            <button
              in:fly={{ y: 10, duration: ms(260), delay: ms(Math.min(i, 8) * 45), easing: cubicOut }}
              class="server-row"
              class:selected={targetAddr === server.addr}
              disabled={busy || codeBusy}
              onclick={() => choose(server.addr)}
            >
              <RoomMark icon={server.room_icon} hue={-85} />
              <span class="server-main">
                <b title={server.name || server.addr}>{server.name || server.addr}</b>
                <span class="dim small-text">LAN · {server.addr} · {server.peers} участн.</span>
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
              class:selected={roomCode === room.code}
              disabled={busy || codeBusy}
              onclick={() => choose(room.code)}
            >
              <RoomMark icon={room.room_icon} country={room.country_code} />
              <span class="server-main">
                <span class="server-title">
                  <b title={room.name || room.code}>{room.name || room.code}</b>
                </span>
                <span class="dim small-text">P2P · {room.version ? `v${room.version}` : `${room.code}`} · {room.peers} участн.</span>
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
        {#if serverQuery.trim() && filteredDiscovered.length + filteredOnlineRooms.length + filteredRecent.length === 0}
          <div class="dim small-text">Ничего не найдено по запросу «{serverQuery.trim()}».</div>
        {/if}
      {:else if scanDone}
        <div class="empty dim">Комнат пока нет. Введите адрес, обновите список или создайте свою комнату.</div>
      {/if}
      {#if $debugKeyPresent && $settings.developerMode}
        <div>
          <button class="btn small" onclick={() => (showDebug = true)}>Диагностика</button>
        </div>
      {/if}
    {:else}
      <RoomIconPicker icon={roomIcon} disabled={busy || codeBusy} onchange={(value) => { roomIcon = value; }} />
      <label>
        <span class="dim">Название комнаты</span>
        <input
          class="input"
          bind:value={serverName}
          disabled={busy || codeBusy}
          maxlength="48"
          placeholder="Например, «Игровая»"
        />
      </label>
      <label>
        <span class="dim">Порт</span>
        <input class="input" type="number" disabled={busy || codeBusy} min="1" max="65535" bind:value={port} />
      </label>
    {/if}
    </div>
    {/key}

    {#if codeStatus}
      <div class="dim small-text" transition:slide={{ duration: ms(200), easing: cubicOut }}>{codeStatus}</div>
    {/if}
    {#if codeError}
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
            disabled={busy || codeBusy}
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
    {/if}

    {#if $session.error}
      <div class="error" transition:slide={{ duration: ms(200), easing: cubicOut }}>{$session.error}</div>
    {/if}

    <button class="btn primary submit" disabled={!canGo} onclick={go}>
      {#if busy || codeBusy}<span class="btn-spin" aria-hidden="true"></span>{/if}
      <span>{busy || codeBusy ? 'Подключение…' : mode === 'host' ? 'Создать и войти' : selectedName ? `Войти · ${selectedName}` : 'Войти'}</span>
    </button>
    </div>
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
    padding: 12px;
    background: radial-gradient(ellipse at 35% 0%, var(--soft), transparent 72%);
    overflow-y: auto;
  }
  .card {
    /* margin:auto centers when it fits and scrolls from the top (no
       clipped/overlapping content) when the window is too short. */
    margin: auto 0;
    width: min(450px, 100%);
    border-radius: 20px;
    max-height: 100%;
    /* Frame clips; .win-scroll inside does the scrolling (see theme.css). */
    overflow: hidden;
    padding: 20px;
    display: flex;
    flex-direction: column;
  }
  .stack {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  h1 { margin: 0; font-size: 23px; letter-spacing: -0.6px; }
  .as-host { padding:0; color:var(--accent); background:none; border:none; text-align:left; font-size:12px; cursor:pointer; }
  .as-host:hover { text-decoration:underline; }
  .destination { position:relative; display:block; }
  .destination .input { height:54px; width:100%; padding:0 15px; font-size:19px; text-align:center; }
  .examples {
    position:absolute; inset:0 16px; display:grid; align-items:center; justify-items:center;
    text-align:center; pointer-events:none;
    font-size:19px; letter-spacing:0.6px; font-variant-numeric:tabular-nums; color:var(--text-dim);
  }
  .examples span { grid-area:1/1; }
  .code-example { animation:code-hint 7s ease-in-out infinite; }
  .address-example { animation:address-hint 7s ease-in-out infinite; opacity:0; }
  @keyframes code-hint {
    0%, 40%, 100% { opacity:1; transform:translateY(0); }
    49%, 91% { opacity:0; transform:translateY(-4px); }
  }
  @keyframes address-hint {
    0%, 41%, 100% { opacity:0; transform:translateY(4px); }
    50%, 90% { opacity:1; transform:translateY(0); }
  }
  @media (prefers-reduced-motion: reduce) {
    .examples span { animation:none; }
    .examples { display:flex; flex-wrap:wrap; justify-content:center; gap:10px; font-size:16px; }
    .address-example { opacity:1; }
  }
  .entry-label { display: flex; justify-content: space-between; font-size: 13px; }
  .entry-label b { color: var(--accent); }
  .empty { font-size: 13px; line-height: 1.55; padding: 10px; }
  .submit { min-height: 42px; }
  .submit span:last-child { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .card > * { flex-shrink: 0; }
  label {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .tabs {
    /* Equal columns so the sliding pill can be positioned purely in
       CSS: width is one column, (100% - padding 8px - gap 6px) / 2,
       and each step shifts it by a column plus the 6px gap. Same
       treatment as .seg::before in StageControls. */
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 6px;
    background: var(--side);
    padding: 4px;
    border-radius: var(--radius);
    position: relative;
  }
  .tabs::before {
    content: '';
    position: absolute;
    top: 4px;
    bottom: 4px;
    left: 4px;
    width: calc((100% - 14px) / 2);
    border-radius: 8px;
    background: var(--accent);
    transform: translateX(calc(var(--tab-i, 0) * (100% + 6px)));
    transition: transform 0.36s var(--ease-spring);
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
    position: relative;
    color: var(--text-dim);
    transition: color 0.22s ease;
  }
  .tabs button:not(.active):hover {
    color: var(--text);
  }
  /* The active state is the sliding pill (.tabs::before), not the
     button's own background — keep the accent text colour only. */
  .tabs button.active {
    background: transparent;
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
    max-height: clamp(110px, 26vh, 240px);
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
    flex: 1;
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
  .section-head > span { font-size: 12px; font-weight: 600; }
  .server-row:disabled { cursor: default; }
  @media (max-height: 560px) {
    .card { padding: 15px; gap: 9px; }
    .pane { gap: 8px; }
    .server-list { max-height: 130px; }
    .server-row { padding: 6px 8px; }
  }
</style>
