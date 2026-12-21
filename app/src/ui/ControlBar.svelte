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
  import { chatView, local, musicState, session } from '../core/state';
  import { stageVisible } from '../core/stage';
  import { cubicOut } from 'svelte/easing';
  import { fade, fly } from 'svelte/transition';
  import Icon from './Icon.svelte';
  import Avatar from './Avatar.svelte';
  import MixerDialog from './MixerDialog.svelte';
  import LeaveDialog from './LeaveDialog.svelte';
  import StageControls from './StageControls.svelte';
  import { ms } from './motion';
  import { tr } from '../core/i18n';

  let { onsettings }: { onsettings: (profileOnly?: boolean) => void } = $props();

  let showMixer = $state(false);
  let windowHeight = $state(window.innerHeight);
  let width = $state(1100);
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
      // Seed resolution/fps from the current effective quality; the
      // standalone bitrate setting is left untouched either way.
      void updateSettings({
        screenPreset: 'custom',
        screenHeight: quality.height,
        screenFps: quality.fps
      });
    } else {
      void updateSettings({ screenPreset: preset });
    }
  }

  function setBitrate(kbps: number) {
    void updateSettings({ screenBitrate: kbps });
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

<svelte:window bind:innerHeight={windowHeight} onpointerdown={onWindowPointerDown} onkeydown={onWindowKeyDown} />

<div class="bar" class:has-stage={$stageVisible} class:narrow={width < ($stageVisible ? 1120 : 770)}
  class:tiny={width < 590} class:stacked={width < 810} bind:clientWidth={width}>
  <button class="profile" title={$tr('Настройки профиля')} onclick={() => onsettings(true)}>
    <Avatar name={$session.meName} src={$settings.avatar} speaking={$local.speaking} size={36} />
    <strong>{$session.meName}</strong>
  </button>
  <div class="group" style:--popover-room={Math.max(150, windowHeight / $settings.uiScale - 176) + 'px'}>
    <button
      class="icon-btn"
      class:danger={micOff}
      aria-pressed={micOff}
      title={$session.serverMuted ? $tr('Микрофон отключён администратором') : !$local.micAvailable ? $tr('Нет микрофона') : $tr('Микрофон')}
      onclick={toggleMute}
    >
      {#key micOff}<span class="swap"><Icon name={micOff ? 'mic-off' : 'mic'} size={20} /></span>{/key}
    </button>
    <button class="icon-btn" class:danger={$local.deafened} aria-pressed={$local.deafened} title={$tr('Звук')} onclick={toggleDeafen}>
      {#key $local.deafened}<span class="swap"><Icon name={$local.deafened ? 'headphones-off' : 'headphones'} size={20} /></span>{/key}
    </button>
    <button class="icon-btn" class:active={$local.cam !== null} class:live={$local.cam !== null} aria-pressed={$local.cam !== null} title={$tr('Камера')} onclick={toggleCamera}>
      {#key !!$local.cam}<span class="swap"><Icon name={$local.cam ? 'camera' : 'camera-off'} size={20} /></span>{/key}
    </button>

    <div class="screen-wrap">
      <button
        class="icon-btn"
        class:active={$local.screen !== null}
        class:live={$local.screen !== null}
        class:armed={showStreamMenu}
        aria-pressed={$local.screen !== null}
        title={$tr('Демонстрация экрана')}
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
          aria-label={$tr('Настройки трансляции экрана')}
          tabindex="-1"
          onpointerdown={(e) => e.stopPropagation()}
          onclick={(e) => e.stopPropagation()}
          onkeydown={(e) => {
            if (e.key !== 'Escape') e.stopPropagation();
          }}
        >
          <div class="win-scroll stack">
          <div class="pop-title">{$tr('Трансляция экрана')}</div>

          <label>
            <span class="dim">{$tr('Качество трансляции экрана')}</span>
            <select class="input" value={$settings.screenPreset} onchange={(e) => setPreset(e.currentTarget.value as QualityPreset)}>
              {#each Object.entries(screenPresets) as [id, p] (id)}
                <option value={id}>{$tr('{label} — {height}p, {fps} к/с', { label: $tr(p.label), height: p.height, fps: p.fps })}</option>
              {/each}
              <option value="custom">{$tr('Свои настройки')}</option>
            </select>
          </label>

          <label>
            <span class="dim">{$tr('Битрейт: {mbps} Мбит/с', { mbps: ($settings.screenBitrate / 1000).toFixed(1) })}</span>
            <input
              type="range"
              min="500"
              max="20000"
              step="500"
              value={$settings.screenBitrate}
              oninput={(e) => setBitrate(Number(e.currentTarget.value))}
            />
          </label>

          {#if $settings.screenPreset === 'custom'}
            <label>
              <span class="dim">{$tr('Разрешение')}</span>
              <select class="input" value={$settings.screenHeight} onchange={(e) => updateSettings({ screenHeight: Number(e.currentTarget.value) })}>
                <option value={360}>360p</option>
                <option value={480}>480p</option>
                <option value={720}>720p</option>
                <option value={1080}>1080p</option>
                <option value={1440}>1440p</option>
                <option value={0}>{$tr('Как на экране')}</option>
              </select>
            </label>
            <label>
              <span class="dim">{$tr('Частота кадров')}</span>
              <select class="input" value={$settings.screenFps} onchange={(e) => updateSettings({ screenFps: Number(e.currentTarget.value) })}>
                <option value={5}>{$tr('5 к/с')}</option>
                <option value={15}>{$tr('15 к/с')}</option>
                <option value={30}>{$tr('30 к/с')}</option>
                <option value={60}>{$tr('60 к/с')}</option>
              </select>
            </label>
          {/if}

          <label>
            <span class="dim">{$tr('Приоритет')}</span>
            <select class="input" value={$settings.screenHint} onchange={(e) => updateSettings({ screenHint: e.currentTarget.value as Settings['screenHint'] })}>
              <option value="motion">{$tr('Плавность (игры, видео)')}</option>
              <option value="detail">{$tr('Чёткость (текст, код)')}</option>
            </select>
          </label>

          <label class="check">
            <input type="checkbox" checked={$settings.screenAudio} onchange={(e) => updateSettings({ screenAudio: e.currentTarget.checked })} />
            {$tr('Системный звук в трансляции экрана')}
          </label>

          <div class="pop-actions">
            <button class="btn small" onclick={() => (showStreamMenu = false)}>{$tr('Отмена')}</button>
            <button class="btn small primary" onclick={startStream}>{$tr('Начать трансляцию')}</button>
          </div>
          </div>
        </div>
      {/if}
    </div>
  </div>

  <div class="stage-center">
    {#if $stageVisible}
      <StageControls compact={width < 1200} />
    {/if}
  </div>

  <button class="icon-btn mixer" title={$tr('Микшер')} aria-label={$tr('Микшер')} onclick={() => (showMixer = true)}>
    <Icon name="mixer" size={20} />
  </button>

  <div class="group right">
    <button
      class="icon-btn"
      class:active={$settings.overlayEnabled}
      aria-pressed={$settings.overlayEnabled}
      title={$settings.overlayKey ? $tr('Оверлей участников поверх других окон ({combo}) (настройка позиции и клавиши — в Настройках)', { combo: formatCombo($settings.overlayKey) }) : $tr('Оверлей участников поверх других окон (настройка позиции и клавиши — в Настройках)')}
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
        title={$tr('Музыка канала — очередь и прослушивание')}
        onclick={toggleMusicPanel}><Icon name="music" size={20} /></button>
    {/if}
    <button class="icon-btn" title={$tr('Настройки')} onclick={() => onsettings()}><Icon name="settings" size={20} /></button>
    <button class="icon-btn danger leave-btn" title={$tr('Выйти')} onclick={() => (showLeaveDialog = true)}>
      <Icon name="phone" size={19} /><span>{$tr('Выйти')}</span>
    </button>
  </div>
</div>

{#if showMixer}
  <MixerDialog onclose={() => (showMixer = false)} />
{/if}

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
    padding: 12px 18px;
    border-top: 1px solid var(--border);
    background: var(--bg-bar);
    --bar-gap: 14px;
    --media-gap: 8px;
    gap: var(--bar-gap);
    flex: none;
  }
  .profile, .group, .stage-center { display:flex; align-items:center; }
  .group { gap:var(--media-gap); }
  .profile {
    flex:1 1 0%; min-width:0; border:0; background:none; cursor:pointer;
    text-align:left; padding:3px; gap:12px;
    /* Spring (see .has-stage below): the profile's flex share is the
       space that pushes the mic group toward the centre when there is
       no stage; the transition glides it back to the corner. */
    transition:
      flex-grow 0.5s var(--ease-out),
      flex-basis 0.5s var(--ease-out);
  }
  .profile:hover strong { color:var(--accent); }
  .profile strong { min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .right {
    flex:1 1 0%; justify-content:flex-end;
    transition:
      flex-grow 0.5s var(--ease-out),
      margin-left 0.5s var(--ease-out);
  }
  /* Keep the slot mounted so it can grow between the media buttons and
     the mixer. When closed, reduce the two bar gaps to a single button gap. */
  .stage-center {
    flex:0 1 0%; min-width:0; justify-content:center;
    margin-right:calc(var(--media-gap) - 2 * var(--bar-gap));
    transition:
      flex-grow 0.5s var(--ease-out),
      flex-basis 0.5s var(--ease-out),
      margin-right 0.5s var(--ease-out);
  }
  .icon-btn { width:42px; height:42px; border-radius:13px; background:var(--surface); }
  .icon-btn:hover { background:var(--bg-hover); }
  .icon-btn.active { color:var(--accent); background:var(--soft); }
  .icon-btn.danger { color:var(--danger); background:color-mix(in srgb,var(--danger) 12%,var(--side)); border-color:transparent; }
  .icon-btn.danger:hover { border-color:var(--danger); }
  .icon-btn.leave-btn { width:auto; gap:8px; font-weight:600; padding:0 13px; font-size:13px; }
  /* As the profile and right group give their spare width to the stage,
     media controls move left and the mixer moves right. */
  .has-stage .profile { flex:0 1 42px; }
  .has-stage .right { flex-grow:0; margin-left:calc(var(--media-gap) - var(--bar-gap)); }
  .bar.has-stage .stage-center { flex-grow:1; margin-right:0; }
  .narrow .profile strong, .narrow .leave-btn span { display:none; }
  .bar.narrow { --bar-gap:8px; --media-gap:5px; padding:10px; }
  .narrow .icon-btn { width:38px; height:38px; padding:0; }
  .tiny .profile { display:none; }
  .bar.tiny { --bar-gap:6px; flex-wrap:wrap; justify-content:center; }
  .tiny .icon-btn { width:34px; height:34px; }
  .bar.has-stage.stacked { flex-wrap:wrap; }
  .stacked.has-stage .stage-center { order:-1; flex-basis:100%; }
  .stacked.has-stage .mixer { margin-left:auto; }
  .swap {
    display: inline-grid;
    place-items: center;
    animation: lv-icon-swap 0.3s var(--ease-spring) backwards;
  }
  .screen-wrap {
    position: relative;
    display: flex;
  }
  .bar.tiny .stream-popover { left:-85px; }
  .icon-btn.armed {
    background: var(--accent);
    color: var(--accent-text);
  }
  .stream-popover {
    position: absolute;
    left: -125px;
    bottom: calc(100% + 10px);
    z-index: 50;
    width: 300px;
    max-width: calc(100vw - 24px);
    max-height: calc(100% + var(--popover-room, 340px));
    /* Frame clips; .win-scroll inside does the scrolling (see theme.css). */
    overflow: hidden;
    padding: 14px;
    display: flex;
    flex-direction: column;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
  }
  .stack {
    display: flex;
    flex-direction: column;
    gap: 12px;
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
</style>
