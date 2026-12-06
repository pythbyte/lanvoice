<script lang="ts">
  import Icon from './Icon.svelte';

  // Shown before a P2P code is handed out (host) or an answer code is
  // created (guest): manual-code pairing has sharp edges (one-shot codes,
  // a ~15s ICE window on the guest side, no direct path through CGNAT)
  // that are much cheaper to learn here than from a failed connection.
  let {
    onconfirm,
    oncancel
  }: { onconfirm: (remember: boolean) => void; oncancel: () => void } = $props();

  let dontShowAgain = $state(false);
</script>

<div class="backdrop" role="presentation" onclick={oncancel}>
  <div
    class="modal panel"
    role="dialog"
    aria-modal="true"
    aria-label="Ограничения P2P-подключения"
    onclick={(e) => e.stopPropagation()}
    onkeydown={(e) => e.key === 'Escape' && oncancel()}
    tabindex="-1"
  >
    <div class="head">
      <h2>Ограничения P2P-подключения</h2>
      <button class="icon-btn small" title="Отмена" onclick={oncancel}>
        <Icon name="close" size={16} />
      </button>
    </div>

    <ul class="limits">
      <li>
        Соединение устанавливается напрямую между двумя машинами. Если прямой
        UDP-путь невозможен — за CGNAT, мобильным хотспотом или симметричным
        NAT — подключение, скорее всего, не состоится. Релей в приложении по
        умолчанию не используется (свой TURN можно указать в Настройки → Сеть).
      </li>
      <li>
        Коды одноразовые, на каждого друга — отдельный код. Обменивайтесь
        кодами заранее и быстро: после создания ответного кода у гостя есть
        лишь около 15 секунд, чтобы хост успел принять ответ, пока ICE не
        сдался по таймауту.
      </li>
      <li>
        Автоматического переподключения нет: при обрыве понадобятся новые коды
        с обеих сторон.
      </li>
      <li>
        Хост должен оставаться в комнате и держать приложение открытым, пока
        друг подключён через P2P.
      </li>
      <li>
        Передача файлов через интернет в этом режиме не работает (включая
        картинки и скриншоты в чате). Голос, камера, демонстрация экрана и
        текст работают как обычно.
      </li>
    </ul>

    <label class="check">
      <input type="checkbox" bind:checked={dontShowAgain} />
      Больше не показывать это предупреждение
    </label>

    <div class="btn-row">
      <button class="btn primary" onclick={() => onconfirm(dontShowAgain)}>Продолжить</button>
      <button class="btn" onclick={oncancel}>Отмена</button>
    </div>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.6);
    display: grid;
    place-items: center;
    z-index: 130;
    padding: 16px;
  }
  .modal {
    width: min(520px, 100%);
    max-height: 92vh;
    overflow-y: auto;
    padding: 18px 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  h2 {
    margin: 0;
    font-size: 17px;
  }
  .limits {
    margin: 0;
    padding-left: 20px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 13px;
    line-height: 1.45;
    color: var(--text);
  }
  .limits li::marker {
    color: var(--accent);
  }
  .check {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    cursor: pointer;
  }
  .btn-row {
    display: flex;
    gap: 8px;
  }
</style>
