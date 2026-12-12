<script lang="ts">
  import {
    leave,
    quitApp,
    toggleCamera,
    toggleDeafen,
    toggleMute,
    toggleOverlay,
    toggleScreen,
    updateSettings
  } from '../core/controller';
  import { formatCombo } from '../core/hotkeys';
  import {
    experimentalFeaturesEnabled,
    resolveScreenQuality,
    screenPresets,
    settings,
    type QualityPreset,
    type Settings
  } from '../core/settings';
  import { debugKeyPresent } from '../core/debug';
  import { chatView, local, localStats, musicState, session } from '../core/state';
  import { stageVisible } from '../core/stage';
  import { cubicOut } from 'svelte/easing';
  import { fade, fly } from 'svelte/transition';
  import Icon from './Icon.svelte';
  import LeaveDialog from './LeaveDialog.svelte';
  import StageControls from './StageControls.svelte';
  import { ms } from './motion';

  let { onsettings }: { onsettings: (profileOnly?: boolean) => void } = $props();

  const micOff = $derived(
    $local.muted || $local.deafened || $session.serverMuted || !$local.micAvailable
  );

  // Screen-share settings live here now, in a small popover above the
  // broadcast button: pressing the button confirms quality/system-audio
  // first and only then starts the capture. While already broadcasting,
  // the same button stops immediately.
  let showStreamMenu = $state(false);
  // The leave button opens a choice (disconnect vs quit the app) instead
  // of disconnecting immediately.
  let showLeaveDialog = $state(false);

  const quality = $derived(resolveScreenQuality($settings));
  const musicActive = $derived($chatView === 'music');
  const musicPlaying = $derived(!!$musicState?.current);

  function toggleMusicPanel(): void {
    chatView.set(musicActive ? 'channel' : 'music');
  }

  function setPreset(preset: QualityPreset) {
    if (preset === 'custom') {
      void updateSettings({
        screenPreset: 'custom',
        screenHeight: quality.height,
        screenFps: quality.fps,
        screenBitrate: Math.round(quality.bitrate / 1000)
      });
    } else {
      void updateSettings({ screenPreset: preset });
    }
  }

  function onScreenButton(): void {
    if ($local.screen) {
      showStreamMenu = false;
      void toggleScreen();
    } else {
      showStreamMenu = !showStreamMenu;
    }
  }

  function startStream(): void {
    showStreamMenu = false;
    void toggleScreen();
  }

  function onWindowPointerDown(e: PointerEvent): void {
    if (showStreamMenu && !(e.target as Element).closest?.('.screen-wrap')) {
      showStreamMenu = false;
    }
  }

  function onWindowKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Escape') showStreamMenu = false;
  }
</script>

<svelte:window onpointerdown={onWindowPointerDown} onkeydown={onWindowKeyDown} />

<div class="bar" class:has-stage={$stageVisible}>
  <div class="spring first" aria-hidden="true"></div>
  <div class="group">
    <button
      class="icon-btn"
      class:danger={micOff}
      aria-pressed={micOff}
      title={$session.serverMuted ? 'Микрофон отключён администратором' : 'Микрофон'}
      onclick={toggleMute}
    >
      {#key micOff}<span class="swap"><Icon name={micOff ? 'mic-off' : 'mic'} size={20} /></span>{/key}
    </button>
    <button class="icon-btn" class:danger={$local.deafened} aria-pressed={$local.deafened} title="Звук" onclick={toggleDeafen}>
      {#key $local.deafened}<span class="swap"><Icon name={$local.deafened ? 'headphones-off' : 'headphones'} size={20} /></span>{/key}
    </button>
    <button class="icon-btn" class:active={$local.cam !== null} class:live={$local.cam !== null} aria-pressed={$local.cam !== null} title="Камера" onclick={toggleCamera}>
      {#key !!$local.cam}<span class="swap"><Icon name={$local.cam ? 'camera' : 'camera-off'} size={20} /></span>{/key}
    </button>

    <div class="screen-wrap">
      <button
        class="icon-btn"
        class:active={$local.screen !== null}
        class:live={$local.screen !== null}
        class:armed={showStreamMenu}
        aria-pressed={$local.screen !== null}
        title="Демонстрация экрана"
        onclick={onScreenButton}
      >
        {#key !!$local.screen}<span class="swap"><Icon name={$local.screen ? 'monitor' : 'monitor-off'} size={20} /></span>{/key}
      </button>

      {#if showStreamMenu}
        <div
          class="stream-popover panel"
          in:fly={{ y: 14, duration: ms(240), easing: cubicOut }}
          out:fade={{ duration: ms(130) }}
          role="dialog"
          aria-label="Настройки трансляции экрана"
          tabindex="-1"
          onpointerdown={(e) => e.stopPropagation()}
          onclick={(e) => e.stopPropagation()}
          onkeydown={(e) => {
            if (e.key !== 'Escape') e.stopPropagation();
          }}
        >
          <div class="pop-title">Трансляция экрана</div>

          <label>
            <span class="dim">Качество трансляции экрана</span>
            <select class="input" value={$settings.screenPreset} onchange={(e) => setPreset(e.currentTarget.value as QualityPreset)}>
              {#each Object.entries(screenPresets) as [id, p] (id)}
                <option value={id}>{p.label} — {p.height}p, {p.fps} к/с, {p.bitrate / 1000} Мбит/с суммарно</option>
              {/each}
              <option value="custom">Свои настройки</option>
            </select>
          </label>

          {#if $settings.screenPreset === 'custom'}
            <label>
              <span class="dim">Разрешение</span>
              <select class="input" value={$settings.screenHeight} onchange={(e) => updateSettings({ screenHeight: Number(e.currentTarget.value) })}>
                <option value={360}>360p</option>
                <option value={480}>480p</option>
                <option value={720}>720p</option>
                <option value={1080}>1080p</option>
                <option value={1440}>1440p</option>
                <option value={0}>Как на экране</option>
              </select>
            </label>
            <label>
              <span class="dim">Частота кадров</span>
              <select class="input" value={$settings.screenFps} onchange={(e) => updateSettings({ screenFps: Number(e.currentTarget.value) })}>
                <option value={5}>5 к/с</option>
                <option value={15}>15 к/с</option>
                <option value={30}>30 к/с</option>
                <option value={60}>60 к/с</option>
              </select>
            </label>
            <label>
              <span class="dim">Битрейт: {($settings.screenBitrate / 1000).toFixed(1)} Мбит/с</span>
              <input
                type="range"
                min="500"
                max="20000"
                step="500"
                value={$settings.screenBitrate}
                oninput={(e) => updateSettings({ screenBitrate: Number(e.currentTarget.value) })}
              />
            </label>
          {/if}

          <label>
            <span class="dim">Приоритет</span>
            <select class="input" value={$settings.screenHint} onchange={(e) => updateSettings({ screenHint: e.currentTarget.value as Settings['screenHint'] })}>
              <option value="motion">Плавность (игры, видео)</option>
              <option value="detail">Чёткость (текст, код)</option>
            </select>
          </label>

          <label class="check">
            <input type="checkbox" checked={$settings.screenAudio} onchange={(e) => updateSettings({ screenAudio: e.currentTarget.checked })} />
            Системный звук в трансляции экрана
          </label>

          <div class="dim small-text">
            Сейчас: {quality.height > 0 ? `${quality.height}p` : 'исходное разрешение'}, {quality.fps} к/с, до {(quality.bitrate / 1_000_000).toFixed(1)} Мбит/с суммарно на всех зрителей — бюджет делится между ними поровну.
            {#if $localStats.adaptLevel > 0}При плохой сети качество для отдельных зрителей автоматически снижается.{/if}
          </div>

          <div class="pop-actions">
            <button class="btn small" onclick={() => (showStreamMenu = false)}>Отмена</button>
            <button class="btn small primary" onclick={startStream}>Начать трансляцию</button>
          </div>
        </div>
      {/if}
    </div>
  </div>

  <div class="stage-center">
    {#if $stageVisible}
      <StageControls />
    {/if}
  </div>

  <div class="group right">
    <button
      class="icon-btn"
      class:active={$settings.overlayEnabled}
      aria-pressed={$settings.overlayEnabled}
      title={`Оверлей участников поверх других окон${$settings.overlayKey ? ` (${formatCombo($settings.overlayKey)})` : ''} (настройка позиции и клавиши — в Настройках)`}
      onclick={toggleOverlay}
    >
      <Icon name="pin" size={20} />
    </button>
    {#if $debugKeyPresent && experimentalFeaturesEnabled($settings)}
      <button
        class="icon-btn"
        class:active={musicActive}
        class:live={musicPlaying}
        aria-pressed={musicActive}
        title="Музыка канала — очередь и прослушивание"
        onclick={toggleMusicPanel}><Icon name="music" size={20} /></button>
    {/if}
    <button class="icon-btn" title="Настройки" onclick={() => onsettings()}><Icon name="settings" size={20} /></button>
  </div>

  <div class="spring" aria-hidden="true"></div>
  <button class="icon-btn danger leave-btn" title="Выйти" onclick={() => (showLeaveDialog = true)}><Icon name="leave" size={20} /></button>
</div>

{#if showLeaveDialog}
  <LeaveDialog
    onclose={() => (showLeaveDialog = false)}
    ondisconnect={() => {
      showLeaveDialog = false;
      void leave();
    }}
    onquit={() => void quitApp()}
  />
{/if}

<style>
  .bar {
    animation: lv-bar-in 0.5s var(--ease-out) 0.08s backwards;
    display: flex;
    align-items: center;
    padding: 12px 16px;
    border-top: 1px solid var(--border);
    background: var(--bg-bar);
  }
  /* Inter-group spacing is margins, not the container gap: the empty
     center slot (width 0 without the stage) would otherwise sandwich
     two gaps into a visible hole between the screen and overlay
     buttons in the centered cluster. Margins transition alongside
     flex-grow so the spread stays smooth. */
  .group.right {
    margin-left: 10px;
    transition: margin 0.5s var(--ease-out);
  }
  .bar.has-stage .group.right {
    margin-left: 0;
  }
  /* Without the stage, the two springs share the free space and keep
     the button groups clustered in the center (leave stays pinned at
     the right edge). When the stage opens, flex-grow transitions to
     the center slot instead: the springs collapse and the groups
     glide apart to the corners while the stage controls fade in. */
  .spring {
    flex: 1 1 0;
    min-width: 0;
    transition:
      flex-grow 0.5s var(--ease-out),
      padding-left 0.5s var(--ease-out);
  }
  .bar.has-stage .spring {
    flex-grow: 0;
  }
  /* The leave button pinned at the right edge would shift the
     centered cluster left of the bar's true center, so the left
     spring carries an extra leave-button width (44px + 10px margin)
     while there is no stage — the cluster then sits dead-center. */
  .bar:not(.has-stage) .spring.first {
    padding-left: 54px;
  }
  .group {
    display: flex;
    flex: none;
    gap: 10px;
  }
  .stage-center {
    display: flex;
    flex: 0 1 auto;
    min-width: 0;
    align-items: center;
    justify-content: center;
    margin: 0;
    transition:
      flex-grow 0.5s var(--ease-out),
      margin 0.5s var(--ease-out);
  }
  .bar.has-stage .stage-center {
    flex-grow: 1;
    margin: 0 16px;
  }
  .leave-btn {
    flex: none;
    margin-left: 10px;
  }
  .swap {
    display: inline-grid;
    place-items: center;
    animation: lv-icon-swap 0.3s var(--ease-spring) backwards;
  }
  .screen-wrap {
    position: relative;
    display: flex;
  }
  .icon-btn.armed {
    background: var(--accent);
    color: var(--accent-text);
  }
  .stream-popover {
    position: absolute;
    left: -8px;
    bottom: calc(100% + 10px);
    z-index: 50;
    width: 300px;
    max-width: calc(100vw - 24px);
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  }
  .pop-title {
    font-weight: 600;
  }
  .pop-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
  .stream-popover label {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .stream-popover label.check {
    flex-direction: row;
    align-items: center;
    gap: 8px;
  }
  .stream-popover input[type='range'] {
    width: 100%;
    accent-color: var(--accent);
  }
  .small-text {
    font-size: 12px;
  }
</style>
