<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import {
    refreshDevices,
    setMonitor,
    startMicTest,
    stopMicTest,
    updateSettings
  } from '../core/controller';
  import { acquireCamera, prepareAvatar, stopStream } from '../core/media';
  import { settings } from '../core/settings';
  import { playSound } from '../core/sounds';
  import { devices, local, meter, monitor } from '../core/state';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';

  // First-run wizard (Act 1): profile, then devices/audio with a live
  // preview of how others will see you. Theme/scale come later, after
  // the first join (see ThemeWelcome in the room).
  //
  // Optional callbacks: the settings debug button mounts the wizard as an
  // overlay over an already-completed onboarding (see App.svelte), where
  // finish() alone would not unmount it — onboardingDone is already true.
  let { onfinish, onexit }: { onfinish?: () => void; onexit?: () => void } = $props();

  let step = $state(0);
  let name = $state($settings.name);
  let about = $state($settings.about);
  let avatarError = $state('');
  let camStream = $state<MediaStream | null>(null);
  let camError = $state('');
  let camEl = $state<HTMLVideoElement>();

  const displayName = $derived(name.trim() || 'User');

  onMount(() => {
    void refreshDevices();
  });

  onDestroy(() => {
    stopStream(camStream);
    camStream = null;
  });

  // Mic test runs only while the audio step is visible.
  $effect(() => {
    if (step !== 1) return;
    void startMicTest();
    return () => {
      void stopMicTest();
    };
  });

  $effect(() => {
    if (camEl && camEl.srcObject !== camStream) camEl.srcObject = camStream;
  });

  async function pickAvatar(e: Event & { currentTarget: HTMLInputElement }) {
    const file = e.currentTarget.files?.[0];
    e.currentTarget.value = '';
    if (!file) return;
    avatarError = '';
    try {
      await updateSettings({ avatar: await prepareAvatar(file) });
    } catch (err) {
      avatarError = err instanceof Error ? err.message : String(err);
    }
  }

  function percent(db: number): number {
    return Math.max(0, Math.min(100, ((db + 80) / 80) * 100));
  }

  async function toggleCamera() {
    if (camStream) {
      stopStream(camStream);
      camStream = null;
      camError = '';
      return;
    }
    camError = '';
    try {
      camStream = await acquireCamera($settings);
    } catch (e) {
      camError = e instanceof Error ? e.message : String(e);
    }
  }

  async function nextFromProfile() {
    await updateSettings({ name: name.trim() || 'User', about: about.trim() });
    step = 1;
  }

  async function finish() {
    stopStream(camStream);
    camStream = null;
    await updateSettings({ onboardingDone: true });
    onfinish?.();
  }
</script>

<div class="screen">
  <div class="card panel">
    <div class="head">
      <h1>LanVoice</h1>
      <span class="dim">Шаг {step + 1} из 2 — {step === 0 ? 'Профиль' : 'Устройства и звук'}</span>
      {#if onexit}
        <button class="btn small" onclick={onexit}>Выйти</button>
      {/if}
    </div>

    <div class="layout">
      <div class="form">
        {#if step === 0}
          <div class="profile">
            <Avatar name={displayName} src={$settings.avatar} size={84} speaking={$meter.open} />
            <div class="avatar-actions">
              <label class="btn small upload">
                <Icon name="image" size={14} />Загрузить аватар
                <input type="file" accept="image/*" onchange={pickAvatar} hidden />
              </label>
              {#if $settings.avatar}
                <button class="btn small" onclick={() => updateSettings({ avatar: null })}>Убрать</button>
              {/if}
            </div>
            {#if avatarError}<div class="error small-text">{avatarError}</div>{/if}
          </div>

          <label>
            <span class="dim">Ваше имя</span>
            <input class="input" bind:value={name} maxlength="32" placeholder="Как к вам обращаться" />
          </label>
          <label>
            <span class="dim">О себе (необязательно)</span>
            <input
              class="input"
              bind:value={about}
              maxlength="120"
              placeholder="Коротко о себе"
              onchange={(e) => updateSettings({ about: e.currentTarget.value })}
            />
          </label>

          <div class="actions">
            <button class="btn primary" disabled={!name.trim()} onclick={() => void nextFromProfile()}>
              Продолжить
            </button>
          </div>
        {:else}
          <label>
            <span class="dim">Микрофон</span>
            <select class="input" value={$settings.micId} onchange={(e) => updateSettings({ micId: e.currentTarget.value })}>
              <option value="">По умолчанию</option>
              {#each $devices.mics as d (d.deviceId)}<option value={d.deviceId}>{d.label || d.deviceId}</option>{/each}
            </select>
          </label>
          <label>
            <span class="dim">Вывод звука</span>
            <select class="input" value={$settings.speakerId} onchange={(e) => updateSettings({ speakerId: e.currentTarget.value })}>
              <option value="">По умолчанию</option>
              {#each $devices.speakers as d (d.deviceId)}<option value={d.deviceId}>{d.label || d.deviceId}</option>{/each}
            </select>
            <button class="btn small test-sound" onclick={() => playSound('connect')}>
              Проверить звук
            </button>
          </label>
          <label>
            <span class="dim">Камера</span>
            <select
              class="input"
              value={$settings.cameraId}
              onchange={async (e) => {
                await updateSettings({ cameraId: e.currentTarget.value });
                if (camStream) {
                  stopStream(camStream);
                  camStream = null;
                  await toggleCamera();
                }
              }}
            >
              <option value="">По умолчанию</option>
              {#each $devices.cameras as d (d.deviceId)}<option value={d.deviceId}>{d.label || d.deviceId}</option>{/each}
            </select>
          </label>

          <div class="box">
            <div class="row">
              <b>Уровень микрофона</b>
              <span class="dim">
                {#if !$local.micAvailable}
                  микрофон недоступен
                {:else}
                  {$meter.db <= -99 ? '−∞' : Math.round($meter.db)} дБ · {$meter.open ? 'передаётся' : 'тишина'}
                {/if}
              </span>
            </div>
            <div class="meter">
              <div class="fill" class:hot={$meter.db >= $settings.voiceThresholdDb} style:width={`${percent($meter.db)}%`}></div>
              <div class="mark" style:left={`${percent($settings.voiceThresholdDb)}%`}></div>
            </div>
            <div class="row">
              <span class="dim small-text">Послушать себя (лучше в наушниках)</span>
              <button class="btn small" class:primary={$monitor} disabled={!$local.micAvailable} onclick={() => setMonitor(!$monitor)}>
                <Icon name="headphones" size={14} />{$monitor ? 'Остановить' : 'Послушать себя'}
              </button>
            </div>
          </div>

          <label class="check">
            <input type="checkbox" checked={$settings.echoCancellation} onchange={(e) => updateSettings({ echoCancellation: e.currentTarget.checked })} />
            Эхоподавление
          </label>
          <label class="check">
            <input type="checkbox" checked={$settings.noiseSuppression} onchange={(e) => updateSettings({ noiseSuppression: e.currentTarget.checked })} />
            Шумоподавление
          </label>
          <label class="check">
            <input type="checkbox" checked={$settings.autoGain} onchange={(e) => updateSettings({ autoGain: e.currentTarget.checked })} />
            Автоусиление
          </label>

          <div class="cam-box">
            {#if camStream}
              <video class="cam-preview" bind:this={camEl} autoplay playsinline muted></video>
              <button class="btn small" onclick={() => void toggleCamera()}>Выключить камеру</button>
            {:else}
              <button class="btn small" onclick={() => void toggleCamera()}>
                <Icon name="camera" size={14} />Показать камеру
              </button>
              {#if camError}<div class="error small-text">{camError}</div>{/if}
            {/if}
          </div>

          <div class="actions">
            <button class="btn" onclick={() => { step = 0; stopStream(camStream); camStream = null; }}>Назад</button>
            <button class="btn primary" onclick={() => void finish()}>Завершить настройку</button>
          </div>
        {/if}
      </div>

      <aside class="preview">
        <span class="dim small-text">Так вас видят другие</span>
        <div class="mock-row">
          <Avatar name={displayName} src={$settings.avatar} size={34} speaking={$meter.open} />
          <span class="mock-name">{displayName}</span>
        </div>
        {#if about.trim()}
          <div class="dim small-text mock-about">{about.trim()}</div>
        {/if}
        <div class="mock-bubble">
          <b>{displayName}</b>
          <div>Привет! Это тестовое сообщение.</div>
        </div>
        {#if step === 1 && camStream}
          <span class="dim small-text">Предпросмотр камеры</span>
        {/if}
      </aside>
    </div>
  </div>
</div>

<style>
  .screen {
    height: 100%;
    display: flex;
    justify-content: center;
    padding: 16px;
    overflow-y: auto;
  }
  .card {
    margin: auto 0;
    width: min(680px, 100%);
    max-height: 100%;
    overflow-y: auto;
    padding: 20px;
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
  h1 {
    margin: 0;
    font-size: 20px;
  }
  .layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 240px;
    gap: 16px;
    align-items: start;
  }
  @media (max-width: 640px) {
    .layout {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .form {
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 0;
  }
  label {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  label.check {
    flex-direction: row;
    align-items: center;
    gap: 8px;
  }
  .profile {
    display: flex;
    align-items: center;
    gap: 14px;
    flex-wrap: wrap;
  }
  .avatar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .upload {
    cursor: pointer;
  }
  .actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 4px;
  }
  .test-sound {
    align-self: flex-start;
  }
  .box {
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    background: var(--bg-input);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .meter {
    position: relative;
    height: 8px;
    border-radius: 4px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    overflow: visible;
  }
  .fill {
    height: 100%;
    border-radius: 4px;
    background: var(--accent);
    transition: width 0.08s linear;
  }
  .fill.hot {
    background: var(--danger);
  }
  .mark {
    position: absolute;
    top: -2px;
    bottom: -2px;
    width: 2px;
    background: var(--text-dim);
  }
  .cam-box {
    display: flex;
    flex-direction: column;
    gap: 8px;
    align-items: flex-start;
  }
  .cam-preview {
    width: 100%;
    aspect-ratio: 16 / 9;
    object-fit: cover;
    border-radius: var(--radius);
    background: #000;
    transform: scaleX(-1);
  }
  .preview {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-input);
    min-width: 0;
  }
  .mock-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .mock-name {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mock-about {
    overflow-wrap: anywhere;
  }
  .mock-bubble {
    padding: 8px 10px;
    border-radius: 10px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 3px;
    overflow-wrap: anywhere;
  }
  .small-text {
    font-size: 13px;
  }
  .error {
    color: var(--danger);
  }
</style>
