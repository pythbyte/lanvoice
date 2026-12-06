<script lang="ts">
  import { acceptAnswerCode, closeHostPairing, createHostOfferCode } from '../core/p2p';
  import { downloadInviteFile, parseAnswerFile } from '../core/p2pFiles';
  import { session } from '../core/state';
  import Icon from './Icon.svelte';

  let { onclose }: { onclose: () => void } = $props();

  interface Pairing {
    pairId: string;
    offerCode: string;
    answerInput: string;
    status: string;
    busy: boolean;
    applied: boolean;
    createdAt: number;
  }

  let pairings = $state<Pairing[]>([]);
  let creating = $state(false);

  function setStatus(pairId: string, status: string) {
    const p = pairings.find((x) => x.pairId === pairId);
    if (p) p.status = status;
  }

  async function createCode() {
    creating = true;
    try {
      let pairId = '';
      const { code, pairId: id } = await createHostOfferCode(`ws://${$session.addr}/ws`, (s) => {
        if (pairId) setStatus(pairId, s);
      });
      pairId = id;
      pairings = [
        ...pairings,
        {
          pairId,
          offerCode: code,
          answerInput: '',
          status: 'Код готов — отправьте его другу',
          busy: false,
          applied: false,
          createdAt: Date.now()
        }
      ];
    } catch (e) {
      pairings = [
        ...pairings,
        {
          pairId: `failed-${Date.now()}`,
          offerCode: '',
          answerInput: '',
          status: `Ошибка создания кода: ${String(e)}`,
          busy: false,
          applied: false,
          createdAt: Date.now()
        }
      ];
    } finally {
      creating = false;
    }
  }

  async function connectFriend(p: Pairing) {
    if (p.busy || p.applied) return;
    p.busy = true;
    p.status = 'Применение ответного кода…';
    try {
      await acceptAnswerCode(p.answerInput);
      p.applied = true;
      p.status = 'Ответ принят, ожидаем подключения друга…';
    } catch (e) {
      p.status = `Ошибка: ${String(e)}`;
    } finally {
      p.busy = false;
    }
  }

  function removePairing(p: Pairing) {
    closeHostPairing(p.pairId);
    pairings = pairings.filter((x) => x.pairId !== p.pairId);
  }

  async function downloadInvite(p: Pairing) {
    try {
      const saved = await downloadInviteFile({
        code: p.offerCode,
        pairId: p.pairId,
        roomName: $session.serverName || undefined,
        createdAt: p.createdAt
      });
      p.status = saved
        ? 'Файл приглашения сохранён — отправьте его другу'
        : 'Сохранение отменено';
    } catch (err) {
      p.status = `Ошибка сохранения файла: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  async function openAnswerFile(e: Event & { currentTarget: HTMLInputElement }, p: Pairing) {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = '';
    if (!file) return;
    if (p.applied) {
      p.status = 'Ответ уже применён — ожидаем подключения друга';
      return;
    }
    try {
      const parsed = parseAnswerFile(await file.text());
      if (parsed.pairId && parsed.pairId !== p.pairId) {
        throw new Error('Этот ответный файл от другого приглашения — выберите файл для именно этого друга');
      }
      p.answerInput = parsed.code;
      await connectFriend(p);
    } catch (err) {
      p.status = `Ошибка файла ответа: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  async function copy(text: string, p: Pairing) {
    try {
      await navigator.clipboard.writeText(text);
      p.status = 'Код скопирован в буфер обмена';
    } catch {
      p.status = 'Не удалось скопировать — выделите и скопируйте вручную';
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
      <h2>Друзья вне локальной сети (P2P)</h2>
      <button class="icon-btn small" title="Закрыть" onclick={onclose}>
        <Icon name="close" size={16} />
      </button>
    </div>

    <p class="dim small-text">
      Для каждого друга — отдельное приглашение: скачайте файл приглашения
      и отправьте другу — он откроет его во вкладке «P2P» и пришлёт ответный
      файл (текстовые коды ниже работают как запасной вариант). Соединения
      устанавливаются напрямую (STUN + UDP hole punching), локальный
      сервер комнаты туннелируется в DataChannel — все друзья могут быть
      в комнате одновременно.
    </p>

    <button class="btn primary" disabled={creating} onclick={() => void createCode()}>
      {creating ? 'Создание кода…' : 'Создать код приглашения'}
    </button>

    {#each pairings as p, i (p.pairId)}
      <div class="pairing">
        <div class="pairing-head">
          <b>Друг {i + 1}</b>
          <span class="dim small-text status">{p.status}</span>
          <button class="icon-btn small" title="Убрать приглашение" onclick={() => removePairing(p)}>
            <Icon name="close" size={13} />
          </button>
        </div>
        {#if p.offerCode}
          <label>
            <span class="dim">Код приглашения (другу)</span>
            <textarea class="input code-box" readonly rows="4" value={p.offerCode}></textarea>
          </label>
          <div class="btn-row">
            <button class="btn small" onclick={() => void copy(p.offerCode, p)}>Копировать код</button>
            <button class="btn small" onclick={() => void downloadInvite(p)}>
              Скачать приглашение
            </button>
          </div>
        {/if}
        <label>
          <span class="dim">Ответный код от друга</span>
          <textarea
            class="input code-box"
            bind:value={p.answerInput}
            rows="4"
            placeholder="Вставьте ответный код сюда"
          ></textarea>
        </label>
        <div class="btn-row">
          <label class="btn small upload">
            <Icon name="folder" size={14} />Открыть ответный файл
            <input
              type="file"
              accept=".lvinvite,.json,.txt"
              disabled={p.busy || p.applied}
              onchange={(e) => void openAnswerFile(e, p)}
              hidden
            />
          </label>
          <button
            class="btn small primary"
            disabled={p.busy || p.applied || !p.answerInput.trim()}
            onclick={() => void connectFriend(p)}
          >
            Подключить друга
          </button>
        </div>
      </div>
    {/each}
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
  .btn-row {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .upload {
    cursor: pointer;
  }
  .pairing {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-input);
  }
  .pairing-head {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .pairing-head .icon-btn {
    width: 28px;
    height: 28px;
    flex: none;
    margin-left: auto;
  }
  .status {
    flex: 1;
    min-width: 0;
  }
  .code-box {
    font-family: ui-monospace, Consolas, monospace;
    font-size: 11px;
    color: var(--text);
    word-break: break-all;
    resize: vertical;
  }
</style>
