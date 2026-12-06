<script lang="ts">
  import { acceptAnswerCode, createHostOfferCode } from '../core/p2p';
  import { session } from '../core/state';
  import Icon from './Icon.svelte';

  let { onclose }: { onclose: () => void } = $props();

  let offerCode = $state('');
  let answerInput = $state('');
  let status = $state('Создайте код приглашения и отправьте его другу.');
  let busy = $state(false);

  async function createCode() {
    busy = true;
    status = 'Создание кода… (сбор ICE-кандидатов через STUN)';
    try {
      offerCode = await createHostOfferCode(`ws://${$session.addr}/ws`, (s) => (status = s));
    } catch (e) {
      status = `Ошибка: ${String(e)}`;
    } finally {
      busy = false;
    }
  }

  async function connectFriend() {
    busy = true;
    status = 'Применение ответного кода…';
    try {
      await acceptAnswerCode(answerInput);
      status = 'Ответ принят, ожидаем подключения друга…';
    } catch (e) {
      status = `Ошибка: ${String(e)}`;
    } finally {
      busy = false;
    }
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      status = 'Код скопирован в буфер обмена';
    } catch {
      status = 'Не удалось скопировать — выделите и скопируйте вручную';
    }
  }
</script>

<div class="backdrop" role="presentation" onclick={onclose}>
  <div
    class="modal panel"
    role="dialog"
    aria-modal="true"
    aria-label="P2P подключение по коду"
    onclick={(e) => e.stopPropagation()}
    onkeydown={(e) => e.key === 'Escape' && onclose()}
    tabindex="-1"
  >
    <div class="head">
      <h2>Друг вне локальной сети (P2P)</h2>
      <button class="icon-btn small" title="Закрыть" onclick={onclose}>
        <Icon name="close" size={16} />
      </button>
    </div>

    <p class="dim small-text">
      Создайте код и отправьте его другу любым способом. Друг вставит код в
      LanVoice (вкладка «По коду»), пришлёт ответный — вставьте его сюда.
      Соединение между вами установится напрямую (STUN + UDP hole punching),
      локальный сервер комнаты туннелируется в DataChannel.
    </p>

    <button class="btn primary" disabled={busy} onclick={() => void createCode()}>
      Создать код приглашения
    </button>

    {#if offerCode}
      <label>
        <span class="dim">Код приглашения (другу)</span>
        <textarea class="input code-box" readonly rows="4" value={offerCode}></textarea>
      </label>
      <div>
        <button class="btn small" onclick={() => void copy(offerCode)}>Копировать код</button>
      </div>
    {/if}

    <label>
      <span class="dim">Ответный код от друга</span>
      <textarea
        class="input code-box"
        bind:value={answerInput}
        rows="4"
        placeholder="Вставьте ответный код сюда"
      ></textarea>
    </label>
    <div>
      <button
        class="btn small primary"
        disabled={busy || !answerInput.trim()}
        onclick={() => void connectFriend()}
      >
        Подключить друга
      </button>
    </div>

    <div class="dim small-text status">{status}</div>
  </div>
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
    width: min(520px, 100%);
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
  label {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .modal > .btn {
    align-self: flex-start;
  }
  .code-box {
    font-family: ui-monospace, Consolas, monospace;
    font-size: 11px;
    color: var(--text);
    word-break: break-all;
    resize: vertical;
  }
  .status {
    min-height: 1.2em;
  }
</style>
