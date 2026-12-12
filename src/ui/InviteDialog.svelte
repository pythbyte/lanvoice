<script lang="ts">
  import { cubicIn } from 'svelte/easing';
  import { fade, scale } from 'svelte/transition';
  import { ms } from './motion';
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

  async function copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      note = `${what} скопировано`;
    } catch {
      note = 'Не удалось скопировать — выделите и скопируйте вручную';
    }
  }
</script>

<div
  class="backdrop"
  role="presentation"
  onclick={onclose}
  out:fade|global={{ duration: ms(160) }}
>
  <div
    class="modal panel"
    out:scale|global={{ start: 0.96, duration: ms(160), easing: cubicIn }}
    role="dialog"
    aria-modal="true"
    aria-label="Пригласить друга"
    onclick={(e) => e.stopPropagation()}
    onkeydown={(e) => e.key === 'Escape' && onclose()}
    tabindex="-1"
  >
    <div class="head">
      <h2>Пригласить друга</h2>
      <button class="icon-btn small" title="Закрыть" onclick={onclose}>
        <Icon name="close" size={16} />
      </button>
    </div>

    {#if $hostInvite?.code}
      <p class="dim small-text">
        Отправьте друзьям этот код: они вводят его в LanVoice на вкладке «Онлайн». Один код
        подходит для всех друзей, пока эта комната открыта. Пароль комнаты, если он задан, друзья
        вводят отдельно.
      </p>
      <div class="code">{$hostInvite.code}</div>
      <div class="btn-row">
        <button class="btn small" onclick={() => void copy($hostInvite?.code ?? '', 'Код')}>
          Копировать код
        </button>
        <button
          class="btn small primary"
          onclick={() => void copy(inviteLink($hostInvite?.code ?? ''), 'Ссылка')}
        >
          Копировать ссылку
        </button>
      </div>
      <div class="dim small-text">
        Ссылка открывается в браузере и сразу запускает LanVoice на компьютере друга, где
        приложение уже установлено.
      </div>
      <div class="dim small-text">{$hostInvite.status}</div>

      <label class="publish-toggle">
        <input
          type="checkbox"
          checked={$hostInvite.public}
          onchange={(e) => setHostPublic(e.currentTarget.checked)}
        />
        <span>Показывать в общем списке серверов</span>
      </label>
      {#if $hostInvite.public}
        <div class="dim small-text">
          Комната видна всем пользователям LanVoice во вкладке «Подключиться» — код можно больше не
          отправлять вручную.
        </div>
      {/if}

      <div class="guests">
        <b>Зашли по коду</b>
        {#if $hostInvite.guests.length === 0}
          <span class="dim small-text">Пока никого</span>
        {/if}
        {#each $hostInvite.guests as g (g.peerId)}
          <div class="guest">
            <span>{g.label}</span>
            <span class="dim small-text">{g.status}</span>
          </div>
        {/each}
      </div>

      <div class="btn-row">
        <button class="btn small" onclick={closeAccess}>Закрыть доступ по коду</button>
        {#if $debugKeyPresent && $settings.developerMode}
          <button class="btn small" onclick={() => (showDebug = true)}>Диагностика</button>
        {/if}
      </div>
    {:else if $settings.localNetworkOnly}
      <p class="dim small-text">
        Включён режим «только локальная сеть»: онлайн-коды отключены. Друзья из вашей сети находят
        комнату на вкладке «Подключиться». Чтобы приглашать по коду, выключите режим в Настройки →
        Сеть.
      </p>
    {:else}
      <p class="dim small-text">
        Создайте код комнаты и отправьте его другу: он введёт код в LanVoice, и вы соединитесь
        напрямую, без обмена длинными кодами. Через сервер сигналинга идёт только установка
        соединения.
      </p>
      {#if $hostInvite}
        <div class="dim small-text">{$hostInvite.status}</div>
      {/if}
      <label class="publish-toggle">
        <input
          type="checkbox"
          checked={publishPublic}
          onchange={(e) => (publishPublic = e.currentTarget.checked)}
        />
        <span>Показывать в общем списке серверов</span>
      </label>
      <p class="dim small-text">
        Если отметить, комнату увидит любой пользователь LanVoice на вкладке «Подключиться» и
        сможет войти без кода. Код при этом тоже станет публичным — защитит только пароль комнаты,
        если он задан.
      </p>
      <div class="btn-row">
        <button class="btn primary" disabled={creating} onclick={() => void createCode()}>
          {creating ? 'Создание кода…' : 'Создать код'}
        </button>
        {#if $debugKeyPresent && $settings.developerMode}
          <button class="btn small" onclick={() => (showDebug = true)}>Диагностика</button>
        {/if}
      </div>
    {/if}

    {#if error}
      <div class="error">{error}</div>
    {/if}
    {#if note}
      <div class="dim small-text">{note}</div>
    {/if}
    <div class="dim small-text">
      Если друг не может подключиться из мобильного интернета или из-за строгого NAT, может
      понадобиться TURN-сервер (Настройки → Сеть).
    </div>
  </div>

  {#if showDebug && $debugKeyPresent && $settings.developerMode}
    <P2pDebug onclose={() => (showDebug = false)} />
  {/if}
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.55);
    display: grid;
    place-items: center;
    z-index: 110;
    padding: 16px;
  }
  .modal {
    width: min(480px, 100%);
    max-height: 92vh;
    overflow-y: auto;
    padding: 18px 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .head .icon-btn {
    width: 36px;
    height: 36px;
    flex: none;
  }
  h2 {
    margin: 0;
    font-size: 17px;
  }
  .small-text {
    font-size: 13px;
    margin: 0;
  }
  .btn-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .code {
    font-family: ui-monospace, Consolas, monospace;
    font-size: 34px;
    font-weight: 700;
    letter-spacing: 4px;
    text-align: center;
    padding: 14px 8px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-input);
    user-select: all;
  }
  .guests {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-input);
  }
  .guest {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .publish-toggle {
    display: flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
    font-size: 14px;
  }
</style>
