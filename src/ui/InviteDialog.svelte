<script lang="ts">
  import { onMount } from 'svelte';
  import RoomMark from './RoomMark.svelte';
  import { settings } from '../core/settings';
  import { debugKeyPresent } from '../core/debug';
  import { closeInvite, hostInvite, inviteLink, setHostPublic, startHosting } from '../core/signaling';
  import { session } from '../core/state';
  import Icon from './Icon.svelte';
  import P2pDebug from './P2pDebug.svelte';

  let { onclose }: { onclose: () => void } = $props();

  let creating = $state(false);
  let error = $state('');
  let note = $state('');
  let showDebug = $state(false);
  let publishPublic = $state(false);

  async function createCode() {
    if (creating) return;
    creating = true;
    error = '';
    note = '';
    try {
      await startHosting(`ws://${$session.addr}/ws`, {
        public: publishPublic,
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
    note = 'Доступ по коду закрыт. Уже подключённые друзья остаются в комнате.';
  }

  let dialog: HTMLDialogElement;
  const code = $derived($hostInvite?.code ?? '');
  const published = $derived(code ? !!$hostInvite?.public : publishPublic);
  const address = $derived($session.shareAddr || $session.addr);

  onMount(() => dialog.showModal());

  async function copy(text: string, success: string) {
    try {
      await navigator.clipboard.writeText(text);
      note = success;
    } catch {
      note = 'Не удалось скопировать. Выделите текст и нажмите Ctrl+C.';
    }
  }

  function outside(e: MouseEvent) {
    if (e.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) {
      dialog.close();
    }
  }
</script>

<dialog bind:this={dialog} {onclose} aria-labelledby="invite-label" onclick={outside}
  oncancel={(e) => { if (showDebug) { e.preventDefault(); showDebug = false; } }}>
  <header>
    <RoomMark icon={$session.roomIcon} />
    <div>
      <h2 id="invite-label">Пригласить друга</h2>
      <div class="room-name">{$session.serverName || 'LanVoice'}</div>
    </div>
    <button class="dismiss" title="Закрыть" onclick={() => dialog.close()}><Icon name="close" size={17} /></button>
  </header>

  {#if !$settings.localNetworkOnly}
    <section class="ticket">
      {#if code}
        <div class="status"><i></i> Код активен</div>
        <div class="code">{code}</div>
        <div class="actions">
          <button class="btn" onclick={() => copy(code, 'Код скопирован')}><Icon name="copy" size={15} />Код</button>
          <button class="btn primary" onclick={() => copy(inviteLink(code), 'Ссылка скопирована')}>
            <Icon name="link" size={16} />Копировать ссылку
          </button>
        </div>
        <details>
          <summary>Показать ссылку</summary>
          <div class="selectable">{inviteLink(code)}</div>
        </details>
      {:else}
        <h3><Icon name="globe" size={17} /> Через интернет</h3>
        <p>Отправьте другу ссылку или код. Его можно ввести на экране входа в LanVoice.</p>
        <button class="btn primary create" disabled={creating} onclick={createCode}>
          <Icon name="user-plus" size={17} />{creating ? 'Создаём приглашение…' : 'Создать код'}
        </button>
      {/if}
      {#if $hostInvite?.status}<p class="status-text">{$hostInvite.status}</p>{/if}
    </section>

    <label class="visibility">
      <input type="checkbox" checked={published} disabled={creating}
        onchange={(e) => {
          publishPublic = e.currentTarget.checked;
          if (code) setHostPublic(publishPublic);
        }} />
      Показывать в общем списке серверов
    </label>
    <p class="privacy">
      {#if published}
        Название, иконку и код увидят все. {$session.passwordProtected ? 'Для входа нужен пароль.' : 'Войти сможет любой пользователь.'}
      {:else}
        Комната скрыта из общего списка. Поделиться кодом можно лично.
      {/if}
    </p>
    {#if code && $hostInvite}
      <details class="guests">
        <summary>Подключения по коду · {$hostInvite.guests.length}</summary>
        {#each $hostInvite.guests as g (g.peerId)}
          <div class="guest"><b>{g.label}</b><span>{g.status}</span></div>
        {:else}
          <p>Пока никто не подключился.</p>
        {/each}
      </details>
    {/if}
  {:else}
    <p>Включён режим «Только локальная сеть». Для приглашений через интернет отключите его в настройках сети.</p>
  {/if}

  {#if address}
    <div class="local">
      <div>
        <p>В одной сети или VPN</p>
        <strong class="selectable">{address}</strong>
      </div>
      <button class="btn small" title="Скопировать адрес" onclick={() => copy(address, 'Адрес скопирован')}>
        <Icon name="copy" size={15} /> Адрес
      </button>
    </div>
  {/if}

  {#if error}<div class="error" role="alert">{error}</div>{/if}
  {#if note}<div class="note" role="status">{note}</div>{/if}
  <footer>
    {#if !$settings.localNetworkOnly}
      <details>
        <summary>Не получается войти?</summary>
        <p>Проверьте код и пароль комнаты. В мобильных сетях и при строгом NAT может понадобиться TURN-сервер. Его можно указать в разделе «Настройки → Сеть».</p>
      </details>
    {/if}
    {#if code}<button class="revoke" onclick={closeAccess}>Закрыть доступ по коду</button>{/if}
    {#if $debugKeyPresent && $settings.developerMode}
      <button class="btn small" onclick={() => (showDebug = true)}>Диагностика</button>
    {/if}
  </footer>
  {#if showDebug && $debugKeyPresent && $settings.developerMode}
    <P2pDebug onclose={() => (showDebug = false)} />
  {/if}
</dialog>

<style>
  dialog {
    width:min(456px, 94%); max-height:92%; overflow:auto; color:var(--text);
    background:var(--bg-elev); border:1px solid var(--border); border-radius:20px;
    padding:20px; box-shadow:0 18px 60px #0004;
  }
  dialog::backdrop { background:var(--backdrop); }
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
  .dismiss, .revoke { background:none; border:0; padding:6px; color:var(--text-dim); cursor:pointer; border-radius:9px; }
  .dismiss { display:grid; place-items:center; width:32px; height:32px; }
  .dismiss:hover, .revoke:hover { background:var(--bg-hover); }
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
  .status-text, .ticket details { text-align:center; margin-top:9px; }
  .visibility { margin-top:16px; font-size:14px; font-weight:600; cursor:pointer; }
  .visibility input { margin:0; }
  .privacy { margin:6px 0 0 25px; }
  .local { border:1px solid var(--border); padding:10px 12px; border-radius:12px; margin-top:14px; background:var(--bg); }
  .selectable { user-select:all; overflow-wrap:anywhere; font-size:14px; }
  .guests, .note, .error, footer { margin-top:12px; }
  summary { font-size:13px; color:var(--text-dim); cursor:pointer; }
  summary:hover, .note { color:var(--accent); }
  .guest, footer { justify-content:space-between; flex-wrap:wrap; overflow-wrap:anywhere; }
  .revoke { color:var(--danger); font-size:13px; }
  footer:empty { display:none; }
</style>
