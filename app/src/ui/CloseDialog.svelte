<script lang="ts">
  import { cubicIn } from 'svelte/easing';
  import { fade, scale } from 'svelte/transition';
  import { onMount } from 'svelte';
  import { ms } from './motion';
  import Icon from './Icon.svelte';
  import DialogCloseButton from './DialogCloseButton.svelte';
  import { tr } from '../core/i18n';

  let {
    onclose,
    ontray,
    onquit
  }: { onclose: () => void; ontray: () => void; onquit: () => void } = $props();

  let trayBtn = $state<HTMLButtonElement>();

  onMount(() => trayBtn?.focus());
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
    aria-label={$tr('Закрытие окна')}
    tabindex="-1"
    onclick={(e) => e.stopPropagation()}
    onkeydown={(e) => e.key === 'Escape' && onclose()}
  >
    <div class="head">
      <h2>{$tr('Закрыть окно?')}</h2>
      <DialogCloseButton onclick={onclose} label={$tr('Остаться')} />
    </div>

    <p class="dim small-text">
      {$tr('Свернуть в трей — приложение продолжит работать в фоновом режиме. Закрыть — полностью завершить LanVoice.')}
    </p>

    <div class="options">
      <button class="option" bind:this={trayBtn} onclick={ontray}>
        <Icon name="minimize" size={20} />
        <span class="option-text">
          <b>{$tr('Свернуть в трей')}</b>
          <span class="dim small-text">{$tr('Скрыть окно, приложение останется в трее')}</span>
        </span>
      </button>
      <button class="option danger" onclick={onquit}>
        <Icon name="close" size={20} />
        <span class="option-text">
          <b>{$tr('Закрыть приложение')}</b>
          <span class="dim small-text">{$tr('Полностью завершить LanVoice')}</span>
        </span>
      </button>
    </div>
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
    width: min(420px, 100%);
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
  h2 {
    margin: 0;
    font-size: 17px;
  }
  .small-text {
    font-size: 12px;
  }
  p {
    margin: 0;
    line-height: 1.45;
  }
  .options {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .options > * {
    animation: lv-rise-in 0.3s var(--ease-out) backwards;
  }
  .options > :nth-child(2) {
    animation-delay: 0.05s;
  }
  .option {
    display: flex;
    align-items: center;
    gap: 12px;
    text-align: left;
    padding: 12px 14px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-input);
    color: var(--text);
    cursor: pointer;
    transition:
      border-color 0.18s ease,
      background-color 0.18s ease,
      transform 0.16s var(--ease-out),
      box-shadow 0.2s ease;
  }
  .option:hover {
    border-color: var(--accent);
    transform: translateY(-1px);
    box-shadow: 0 4px 14px color-mix(in srgb, var(--accent) 25%, transparent);
  }
  .option:active {
    transform: scale(0.99);
  }
  .option.danger:hover {
    border-color: var(--danger);
    box-shadow: 0 4px 14px color-mix(in srgb, var(--danger) 25%, transparent);
  }
  .option-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
</style>
