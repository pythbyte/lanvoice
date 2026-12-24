<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import RoomMark from './RoomMark.svelte';
  import { ipc, type LocalInterfaceAddr } from '../core/ipc';
  import { settings } from '../core/settings';
  import { debugKeyPresent } from '../core/debug';
  import { closeInvite, hostInvite, inviteLink, setHostPublic, startHosting } from '../core/signaling';
  import { session } from '../core/state';
  import Icon from './Icon.svelte';
  import DialogCloseButton from './DialogCloseButton.svelte';
  import { cancelDialog, closeDialog } from './motion';
  import P2pDebug from './P2pDebug.svelte';
  import { tr } from '../core/i18n';

  let { onclose }: { onclose: () => void } = $props();

  let creating = $state(false);
  let error = $state('');
  let note = $state('');
  let showDebug = $state(false);
  // Id of the copy button that just succeeded ('code' | 'link' | an
  // address value): the button itself flashes a check instead of a
  // note at the bottom of the dialog.
  let copiedId = $state('');
  let copyTimer: number | undefined;
  // Fresh interface list (every adapter the hosted server answers on:
  // physical LAN, VPN, VLAN sub-interfaces), fetched on open so adapters
  // brought up after hosting started are included. Rows the backend
  // flags hidden (hypervisor/service adapters, APIPA, IPv6) stay behind
  // the "show all interfaces" toggle until asked for.
  let localIfaces = $state<LocalInterfaceAddr[]>([]);
  let showAllIfaces = $state(false);

  async function createCode() {
    if (creating) return;
    creating = true;
    error = '';
    note = '';
    try {
      // The room starts private; publishing is offered only once the
      // code exists (checkbox below), via setHostPublic.
      await startHosting(`ws://${$session.addr}/ws`, {
        public: false,
        name: $session.serverName || $settings.serverName,
        passwordProtected: $session.passwordProtected
      });
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      creating = false;
    }
  }

  function closeAccess() {
    closeInvite();
    copiedId = '';
    note = $tr('Доступ по коду закрыт. Уже подключённые друзья остаются в комнате.');
  }

  let dialog: HTMLDialogElement;
  const code = $derived($hostInvite?.code ?? '');
  const published = $derived(!!$hostInvite?.public);
  const address = $derived($session.shareAddr || $session.addr);

  function withPort(ip: string, port: string): string {
    if (!port) return ip;
    return ip.includes(':') && !ip.startsWith('[') ? `[${ip}]:${port}` : `${ip}:${port}`;
  }

  /** Join targets for the same-network section: local interface
   * addresses with the room's port (the hosted server binds 0.0.0.0, so a
   * guest in a VLAN/VPN segment reaches it via that segment's address).
   * Backend-flagged hidden rows (hypervisor/service adapters, APIPA,
   * IPv6) appear only once `showAllIfaces` is on. Falls back to the
   * single session address when the fresh interface list is unavailable
   * (browser dev, older build, non-host). */
  const displayAddrs = $derived.by(() => {
    const port = address.match(/:(\d+)$/)?.[1] ?? '';
    const rows = localIfaces
      .filter((a) => showAllIfaces || !a.hidden)
      .map((a) => ({ name: a.name, value: withPort(a.addr, port) }));
    if (address && !rows.some((r) => r.value === address)) {
      rows.unshift({ name: '', value: address });
    }
    return rows;
  });

  /** Hidden rows not already shown via the session-address fallback. */
  const hiddenIfaceCount = $derived.by(() => {
    const port = address.match(/:(\d+)$/)?.[1] ?? '';
    return localIfaces.filter(
      (a) => a.hidden && withPort(a.addr, port) !== address
    ).length;
  });

  onMount(() => {
    dialog.showModal();
    // Only the host's own interfaces are valid join targets; a guest's
    // local adapters would point at the guest, not the room.
    if ($session.hosting) {
      void ipc
        .localIps()
        .then((list) => {
          localIfaces = list;
        })
        .catch(() => undefined);
    }
  });

  onDestroy(() => {
    if (copyTimer !== undefined) window.clearTimeout(copyTimer);
  });

  async function copy(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      copiedId = id;
      if (copyTimer !== undefined) window.clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => {
        copiedId = '';
        copyTimer = undefined;
      }, 1600);
    } catch {
      copiedId = '';
      note = $tr('Не удалось скопировать. Выделите текст и нажмите Ctrl+C.');
    }
  }

  function outside(e: MouseEvent) {
    if (e.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) {
      void closeDialog(dialog);
    }
  }
</script>

<dialog bind:this={dialog} {onclose} aria-labelledby="invite-label" onclick={outside}
  oncancel={(event) => {
    if (showDebug) {
      event.preventDefault();
      showDebug = false;
    } else {
      cancelDialog(event);
    }
  }}>
  <!-- Scrolling lives on this inner wrapper, not the dialog itself: the
       dialog clips with overflow:hidden + its radius, and the scrollbar
       sits inside the dialog padding instead of hugging (and poking past)
       the frame's rounded corners. -->
  <div class="win-scroll">
  <header>
    <RoomMark icon={$session.roomIcon} />
    <div>
      <h2 id="invite-label">{$tr('Пригласить друга')}</h2>
      <div class="room-name">{$session.serverName || 'LanVoice'}</div>
    </div>
    <DialogCloseButton onclick={() => closeDialog(dialog)} />
  </header>

  {#if !$settings.localNetworkOnly}
    <section class="ticket">
      {#if code}
        <div class="status"><i></i> {$tr('Код активен')}</div>
        <div class="code">{code}</div>
        <div class="actions">
          <button
            class="btn"
            class:copied={copiedId === 'code'}
            title={$tr('Скопировать код')}
            onclick={() => copy('code', code)}
          >
            {#if copiedId === 'code'}
              <span class="check"><Icon name="check" size={15} /></span>{$tr('Скопировано')}
            {:else}
              <Icon name="copy" size={15} />{$tr('Код')}
            {/if}
          </button>
          <button
            class="btn primary"
            class:copied={copiedId === 'link'}
            title={$tr('Скопировать ссылку')}
            onclick={() => copy('link', inviteLink(code))}
          >
            {#if copiedId === 'link'}
              <span class="check"><Icon name="check" size={16} /></span>{$tr('Ссылка скопирована')}
            {:else}
              <Icon name="link" size={16} />{$tr('Копировать ссылку')}
            {/if}
          </button>
        </div>
        <button class="revoke" onclick={closeAccess}>
          <Icon name="lock" size={15} />{$tr('Закрыть доступ по коду')}
        </button>
        <p class="revoke-hint">
          {$tr('Новые друзья не смогут войти по этому коду. Уже подключённые останутся в комнате.')}
        </p>
      {:else}
        <h3><Icon name="globe" size={17} /> {$tr('Через интернет по прямому соединению')}</h3>
        <p>{$tr('Отправьте другу ссылку или код. Его можно ввести на экране входа в LanVoice.')}</p>
        <button class="btn primary create" disabled={creating} onclick={createCode}>
          <Icon name="user-plus" size={17} />{creating ? $tr('Создаём приглашение…') : $tr('Создать код')}
        </button>
      {/if}
      {#if $hostInvite?.status}<p class="status-text">{$hostInvite.status}</p>{/if}
    </section>

    {#if code}
      <label class="visibility">
        <input type="checkbox" checked={published} disabled={creating}
          onchange={(e) => setHostPublic(e.currentTarget.checked)} />
        {$tr('Показывать в общем списке серверов')}
      </label>
      <p class="privacy">
        {#if published}
          {$tr('Название, иконку и код увидят все.')} {$session.passwordProtected ? $tr('Для входа нужен пароль.') : $tr('Войти сможет любой пользователь.')}
        {:else}
          {$tr('Комната скрыта из общего списка. Поделиться кодом можно лично.')}
        {/if}
      </p>
    {/if}
    {#if code && $hostInvite}
      <details class="guests">
        <summary>{$tr('Подключения по коду · {guestsCount}', { guestsCount: $hostInvite.guests.length })}</summary>
        {#each $hostInvite.guests as g (g.peerId)}
          <div class="guest"><b>{g.label}</b><span>{g.status}</span></div>
        {:else}
          <p>{$tr('Пока никто не подключился.')}</p>
        {/each}
      </details>
    {/if}
  {:else}
    <p>{$tr('Включён режим «Только локальная сеть». Для приглашений через интернет отключите его в настройках сети.')}</p>
  {/if}

  {#if displayAddrs.length}
    <section class="local-block">
      <p class="local-title">{$tr('В одной сети, VPN или VLAN')}</p>
      {#each displayAddrs as a (a.value)}
        <div class="local">
          <div>
            {#if a.name}<span class="iface">{a.name}</span>{/if}
            <strong class="selectable">{a.value}</strong>
          </div>
          <button
            class="btn small"
            class:copied={copiedId === a.value}
            title={$tr('Скопировать адрес')}
            onclick={() => copy(a.value, a.value)}
          >
            {#if copiedId === a.value}
              <span class="check"><Icon name="check" size={15} /></span>{$tr('Скопировано')}
            {:else}
              <Icon name="copy" size={15} /> {$tr('Адрес')}
            {/if}
          </button>
        </div>
      {/each}
      {#if hiddenIfaceCount}
        <button class="btn small show-all" onclick={() => (showAllIfaces = !showAllIfaces)}>
          {showAllIfaces
            ? $tr('Скрыть лишние интерфейсы')
            : $tr('Показать все интерфейсы · {hiddenIfaceCount}', { hiddenIfaceCount })}
        </button>
      {/if}
    </section>
  {/if}

  {#if error}<div class="error" role="alert">{error}</div>{/if}
  {#if note}<div class="note" role="status">{note}</div>{/if}
  <footer>
    {#if !$settings.localNetworkOnly}
      <details>
        <summary>{$tr('Не получается войти?')}</summary>
        <p>{$tr('Проверьте код и пароль комнаты. В мобильных сетях и при строгом NAT может понадобиться TURN-сервер. Его можно указать в разделе «Настройки → Сеть».')}</p>
      </details>
    {/if}
    {#if $debugKeyPresent && $settings.developerMode}
      <button class="btn small" onclick={() => (showDebug = true)}>{$tr('Диагностика')}</button>
    {/if}
  </footer>
  </div>
  {#if showDebug && $debugKeyPresent && $settings.developerMode}
    <P2pDebug onclose={() => (showDebug = false)} />
  {/if}
</dialog>

<style>
  dialog {
    width:min(456px, 94%); max-height:92%; overflow:hidden;
    display:flex; flex-direction:column; color:var(--text);
    background:var(--bg-elev); border:1px solid var(--border); border-radius:20px;
    padding:20px; box-shadow:0 18px 60px #0004;
  }
  dialog::backdrop { background:var(--backdrop); }
  /* Scrolling itself is the shared .win-scroll pattern in theme.css
     (inner area inset from the frame by the dialog padding); there is
     nothing window-specific left to style here. */
  header, .actions, .visibility, footer, .status, .guest, .local, h3 {
    display:flex; gap:10px; align-items:center;
  }
  header { gap:12px; margin-bottom:16px; }
  header div, .local div { min-width:0; flex:1; }
  h2, h3, p { margin:0; }
  h2 { font-size:19px; letter-spacing:-0.4px; }
  h3 { font-size:15px; }
  p, .room-name, .guest { color:var(--text-dim); font-size:13px; line-height:1.45; }
  .room-name { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .ticket {
    background:linear-gradient(120deg,var(--soft),color-mix(in srgb,var(--accent) 5%,var(--bg-elev)));
    border:1px solid color-mix(in srgb,var(--accent) 25%,var(--border)); padding:15px; border-radius:15px;
  }
  .ticket p, details p { margin-top:6px; }
  .create { width:100%; margin-top:14px; }
  .actions .primary { flex:1; }
  .actions, .status, footer { justify-content:center; }
  .status { font-size:12px; color:var(--live); font-weight:600; gap:6px; }
  .status i { width:7px; height:7px; border-radius:50%; background:currentColor; }
  .code { text-align:center; font:700 33px/1.7 Consolas,monospace; letter-spacing:4px; user-select:all; }
  .status-text { text-align:center; margin-top:9px; }
  .visibility { margin-top:16px; font-size:14px; font-weight:600; cursor:pointer; }
  .visibility input { margin:0; }
  .privacy { margin:6px 0 0 25px; }
  .local-block { display:flex; flex-direction:column; gap:8px; margin-top:14px; }
  .local-title { font-size:13px; color:var(--text-dim); }
  .local { border:1px solid var(--border); padding:10px 12px; border-radius:12px; background:var(--bg); }
  .iface {
    display:block; font-size:11px; font-weight:600; color:var(--text-dim);
    white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
  }
  .show-all { align-self:flex-start; }
  .selectable { user-select:all; overflow-wrap:anywhere; font-size:14px; }
  .guests, .note, .error, footer { margin-top:12px; }
  summary { font-size:13px; color:var(--text-dim); cursor:pointer; }
  summary:hover, .note { color:var(--accent); }
  .guest, footer { justify-content:space-between; flex-wrap:wrap; overflow-wrap:anywhere; }
  footer:empty { display:none; }
  /* Closing code access: a full-width danger button inside the code
     ticket, so it cannot be mistaken for a secondary footer link. */
  .revoke {
    display:flex; align-items:center; justify-content:center; gap:8px; width:100%;
    margin-top:14px; padding:10px 16px; border-radius:var(--radius); cursor:pointer;
    border:1px solid color-mix(in srgb,var(--danger) 60%,transparent);
    background:color-mix(in srgb,var(--danger) 12%,transparent);
    color:var(--danger); font:inherit; font-size:14px; font-weight:700;
    transition:background-color .15s ease,border-color .15s ease,transform .05s ease;
  }
  .revoke:hover {
    background:color-mix(in srgb,var(--danger) 22%,transparent);
    border-color:var(--danger);
  }
  .revoke:active { transform:scale(.985); }
  .revoke-hint { text-align:center; font-size:12px; }
  /* Copy feedback lives on the button itself: a live-tinted state with a
     popping check, held briefly then faded back by the timer in copy(). */
  .actions .btn, .local .btn { transition:background-color .18s ease,border-color .18s ease; }
  .btn.copied {
    border-color:var(--live);
    background:color-mix(in srgb,var(--live) 18%,var(--bg-hover));
  }
  .btn.primary.copied {
    border-color:var(--live);
    background:color-mix(in srgb,var(--live) 35%,var(--accent));
  }
  .check { display:inline-flex; animation:copy-pop .28s cubic-bezier(.2,1.6,.4,1); }
  @keyframes copy-pop {
    0% { transform:scale(.4) rotate(-20deg); opacity:.4; }
    60% { transform:scale(1.2) rotate(4deg); }
    100% { transform:scale(1) rotate(0deg); opacity:1; }
  }
  @media (prefers-reduced-motion: reduce) {
    .check { animation:none; }
    .revoke:active { transform:none; }
  }
</style>
