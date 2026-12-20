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
  class:tiny={width < ($stageVisible ? 810 : 590)} bind:clientWidth={width}>
  <button class="profile" title="Настройки профиля" onclick={() => onsettings(true)}>
    <Avatar name={$session.meName} src={$settings.avatar} speaking={$local.speaking} size={36} />
    <span>
      <strong>{$session.meName}</strong>
      <small class:off={micOff}>{$session.serverMuted ? 'Отключён администратором' : !$local.micAvailable ? 'Нет микрофона' : micOff ? 'Микрофон выключен' : 'Микрофон включён'}</small>
    </span>
  </button>
  <div class="group" style:--popover-room={Math.max(150, windowHeight / $settings.uiScale - 176) + 'px'}>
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
          <div class="win-scroll stack">
          <div class="pop-title">Трансляция экрана</div>

          <label>
            <span class="dim">Качество трансляции экрана</span>
            <select class="input" value={$settings.screenPreset} onchange={(e) => setPreset(e.currentTarget.value as QualityPreset)}>
              {#each Object.entries(screenPresets) as [id, p] (id)}
                <option value={id}>{p.label} — {p.height}p, {p.fps} к/с</option>
              {/each}
              <option value="custom">Свои настройки</option>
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
              oninput={(e) => setBitrate(Number(e.currentTarget.value))}
            />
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

          <div class="pop-actions">
            <button class="btn small" onclick={() => (showStreamMenu = false)}>Отмена</button>
            <button class="btn small primary" onclick={startStream}>Начать трансляцию</button>
          </div>
          </div>
        </div>
      {/if}
    </div>
    <button class="icon-btn" title="Микшер" aria-label="Микшер" onclick={() => (showMixer = true)}>
      <Icon name="mixer" size={20} />
    </button>
  </div>

  <div class="stage-center">
    {#if $stageVisible}
      <StageControls compact={width < 1200} />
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
    <button class="icon-btn danger leave-btn" title="Выйти" onclick={() => (showLeaveDialog = true)}>
      <Icon name="phone" size={19} /><span>Выйти</span>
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
    gap: 14px;
    flex: none;
  }
  .profile, .group, .stage-center { display:flex; align-items:center; gap:8px; }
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
  .profile span { min-width:0; }
  strong, small { display:block; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  small { color:var(--live); margin-top:3px; font-size:11.5px; }
  small.off { color:var(--text-dim); }
  .right {
    flex:1 1 0%; justify-content:flex-end;
    transition:
      flex-grow 0.5s var(--ease-out),
      flex-basis 0.5s var(--ease-out);
  }
  /* Centre slot for the stage controls. Always mounted at width 0
     (display:none would make flex-grow snap instead of glide), with
     a negative right margin cancelling one container gap so the
     empty slot does not sandwich two gaps into the mic/right spacing
     while closed — the pre-Renew bar solved the same hole with
     margins on the groups. */
  .stage-center {
    flex:0 1 0%; min-width:0; justify-content:center;
    margin-right:-14px;
    transition:
      flex-grow 0.5s var(--ease-out),
      flex-basis 0.5s var(--ease-out),
      margin-right 0.5s var(--ease-out);
  }
  .bar.narrow .stage-center { margin-right:-8px; }
  .bar.tiny .stage-center { margin-right:-6px; }
  .icon-btn { width:42px; height:42px; border-radius:13px; background:var(--surface); }
  .icon-btn:hover { background:var(--bg-hover); }
  .icon-btn.active { color:var(--accent); background:var(--soft); }
  .icon-btn.danger { color:var(--danger); background:color-mix(in srgb,var(--danger) 12%,var(--side)); border-color:transparent; }
  .icon-btn.danger:hover { border-color:var(--danger); }
  .icon-btn.leave-btn { width:auto; gap:8px; font-weight:600; padding:0 13px; font-size:13px; }
  /* Stage open: the springs collapse into the centre slot — the
     profile narrows to the avatar alone (its basis is the avatar box,
     36px + 3px padding each side; the name span truncates away as
     the width animates instead of vanishing), the mic group glides
     left toward it, the stage controls grow into the middle, and
     the right group stays pinned to the right edge (its 240px basis
     leaves the slack to the centre slot; buttons justify to the
     edge, so extra basis is invisible). Closing reverses all of it:
     the mic group — mixer last — glides back right to the centre
     cluster. */
  .has-stage .profile { flex:0 1 42px; }
  .has-stage .right { flex:0 1 240px; }
  .bar.has-stage .stage-center { flex-grow:1; margin-right:0; }
  .narrow .profile span, .narrow .leave-btn span { display:none; }
  .bar.narrow { gap:8px; padding:10px; }
  .narrow .icon-btn { width:38px; height:38px; padding:0; }
  .narrow .group { gap:5px; }
  .tiny .profile { display:none; }
  .bar.tiny { flex-wrap:wrap; justify-content:center; gap:6px; }
  .tiny .icon-btn { width:34px; height:34px; }
  .tiny.has-stage .stage-center { order:-1; flex-basis:100%; }
  /* Wrapped layout: the fixed 240px right basis would crowd the row;
     the group's own width is the right size there. */
  .tiny.has-stage .right { flex-basis:auto; }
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
