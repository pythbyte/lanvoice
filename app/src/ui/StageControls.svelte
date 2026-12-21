<script lang="ts">
  import { fade } from 'svelte/transition';
  import { ms } from './motion';
  import {
    cinemaMode,
    exitStage,
    setStageMode,
    setStageSnap,
    stageLayout,
    type StageMode
  } from '../core/stage';
  import { local, peers, session } from '../core/state';
  import Icon from './Icon.svelte';
  import { tr } from '../core/i18n';

  let { compact = false }: { compact?: boolean } = $props();

  // Stage settings live in the center of the control bar (next to the
  // mic/camera buttons), shown only while the stage is open. They used
  // to be a toolbar inside the stage: a row in grid/focus mode and an
  // absolute overlay in the canvas corner in free mode.

  const layout = $derived($stageLayout);
  const mode = $derived(layout.mode);
  const snap = $derived(layout.snap);

  // Are we currently watching anything remote? (Mirrors the wantsWatch
  // half of stageVisible in core/stage.)
  const hasRemoteWatch = $derived.by(() =>
    Object.values($peers).some(
      (p) =>
        p.channel === $session.channel &&
        ((p.state.screen && p.watching) || (p.state.camera && p.camWatching))
    )
  );

  // The exit button is enabled while there is anything to leave: watching
  // someone else and/or broadcasting ourselves (it ends both).
  const canExitStage = $derived(hasRemoteWatch || !!$local.cam || !!$local.screen);

  const modeButtons: { mode: StageMode; icon: string; label: string }[] = [
    { mode: 'grid', icon: 'layout-grid', label: 'Сетка' },
    { mode: 'free', icon: 'move', label: 'Свободно' },
    { mode: 'focus', icon: 'layout-focus', label: 'Фокус' }
  ];
  // Index drives the sliding accent pill behind the active button
  // (.seg::before below), mirroring the --tab-i pill of the mode tabs
  // on the connect screen.
  const modeIndex = $derived(Math.max(0, modeButtons.findIndex((b) => b.mode === mode)));
</script>

<div class="stage-controls" class:compact in:fade={{ duration: ms(200) }} out:fade={{ duration: ms(150) }}>
  <div class="seg" role="group" aria-label={$tr('Режим раскладки сцены')} style:--seg-i={modeIndex}>
    {#each modeButtons as b (b.mode)}
      <button
        class="seg-btn"
        class:active={mode === b.mode}
        title={$tr(b.label)}
        aria-pressed={mode === b.mode}
        onclick={() => setStageMode(b.mode)}
      >
        <Icon name={b.icon} size={15} /><span>{$tr(b.label)}</span>
      </button>
    {/each}
  </div>
  {#if mode === 'free'}
    <button
      class="tool-btn"
      class:active={snap}
      title={snap ? $tr('Привязка включена — нажмите, чтобы выключить') : $tr('Включить привязку к краям и сетке 16 px')}
      aria-pressed={snap}
      onclick={() => setStageSnap(!snap)}
    >
      <Icon name="link" size={15} />
    </button>
  {/if}
  <button
    class="tool-btn"
    class:active={$cinemaMode}
    title={$cinemaMode ? $tr('Выйти из кинорежима') : $tr('Кинорежим: скрыть каналы и чат')}
    aria-pressed={$cinemaMode}
    onclick={() => cinemaMode.set(!$cinemaMode)}
  >
    <Icon name="monitor" size={15} />
  </button>
  <button
    class="tool-btn exit-watch"
    disabled={!canExitStage}
    title={canExitStage
      ? $tr('Выйти со сцены: прекратить просмотр и завершить свою трансляцию (экран и камеру)')
      : $tr('Вы не смотрите трансляции и не раздаёте')}
    onclick={exitStage}
  >
    <Icon name="leave" size={15} />
  </button>
</div>

<style>
  .stage-controls {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .seg {
    /* Equal columns (like the connect-screen tabs) so the sliding
       pill below can be positioned purely in CSS. */
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    position: relative;
    padding: 3px;
    gap: 2px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--bg-elev) 88%, transparent);
    border: 1px solid var(--border);
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.3);
  }
  /* Sliding accent pill behind the active mode button — the same
     treatment as .tabs::before on the connect screen: width is one
     column, (100% - padding 6px - gaps 4px) / 3, and each step
     shifts it by a column plus the 2px gap. */
  .seg::before {
    content: '';
    position: absolute;
    top: 3px;
    bottom: 3px;
    left: 3px;
    width: calc((100% - 10px) / 3);
    border-radius: 7px;
    background: var(--accent);
    transform: translateX(calc(var(--seg-i, 0) * (100% + 2px)));
    transition: transform 0.36s var(--ease-spring);
  }
  .seg-btn {
    position: relative;
  }
  .seg-btn,
  .tool-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 5px 10px;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text-dim);
    font-size: 12px;
    cursor: pointer;
  }
  .seg-btn:hover,
  .tool-btn:hover {
    color: var(--text);
    background: var(--bg-hover);
  }
  .seg-btn.active,
  .tool-btn.active {
    background: var(--accent);
    color: var(--accent-text);
  }
  /* The seg active state is the sliding pill (.seg::before), not the
     button's own background — keep the accent text colour only. */
  .seg-btn.active {
    background: transparent;
  }
  .tool-btn {
    width: 32px;
    height: 32px;
    padding: 0;
    border-radius: 10px;
    background: color-mix(in srgb, var(--bg-elev) 88%, transparent);
    border: 1px solid var(--border);
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.3);
  }
  .tool-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .exit-watch:not(:disabled):hover {
    background: var(--danger);
    color: #fff;
  }
  .seg-btn,
  .tool-btn {
    transition:
      background-color 0.18s ease,
      color 0.18s ease,
      transform 0.16s var(--ease-out),
      box-shadow 0.18s ease;
  }
  .tool-btn:hover:not(:disabled) {
    transform: translateY(-1px);
  }
  .tool-btn:active:not(:disabled),
  .seg-btn:active {
    transform: scale(0.93);
  }
  /* Narrow window: icon-only mode switcher, the labels would not fit
   * between the mic/camera group and the right-hand group. */
  .compact .seg-btn span { display: none; }
</style>
