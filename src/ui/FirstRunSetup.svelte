<script lang="ts">
  import { onMount } from 'svelte';
  import {
    ensureCameraPermission,
    refreshDevices,
    setMonitor,
    startMicTest,
    stopMicTest,
    updateSettings
  } from '../core/controller';
  import { settings, type Settings } from '../core/settings';
  import { playSound } from '../core/sounds';
  import { devices, local, meter, monitor } from '../core/state';
  import Avatar from './Avatar.svelte';
  import AvatarPicker from './AvatarPicker.svelte';
  import HotkeySettings from './HotkeySettings.svelte';
  import Icon from './Icon.svelte';
  import Logo from './Logo.svelte';

  // First-run wizard (Act 1): welcome screen, then profile, then
  // devices/audio with a live preview of how others will see you.
  // Theme/scale come later, after the first join (see ThemeWelcome).
  //
  // Optional callbacks: the settings debug button mounts the wizard as an
  // overlay over an already-completed onboarding (see App.svelte), where
  // finish() alone would not unmount it — onboardingDone is already true.
  let { onfinish, onexit }: { onfinish?: () => void; onexit?: () => void } = $props();

  let step = $state(0);
  let name = $state($settings.name);
  let about = $state($settings.about);

  const displayName = $derived(name.trim() || 'User');

  // Camera permission: enumerateDevices() returns empty ids/labels for
  // videoinput until getUserMedia({video}) has been granted once, so the
  // camera list stays hidden until the user clicks the picker and the
  // permission request goes out; only then is the list refreshed.
  const cameraGranted = $derived($devices.cameras.some((d) => d.label));
  let cameraRequesting = $state(false);
  let cameraAccessDenied = $state(false);

  async function requestCameraOnInteract(e: Event) {
    if (cameraGranted || cameraRequesting) return;
    // Keep the (still empty) picker closed until permission resolves;
    // the next click opens it with the real list.
    e.preventDefault();
    cameraRequesting = true;
    cameraAccessDenied = false;
    const ok = await ensureCameraPermission();
    cameraRequesting = false;
    if (!ok) cameraAccessDenied = true;
  }

  onMount(() => {
    void refreshDevices();
  });

  // Mic test runs only while the audio step is visible.
  $effect(() => {
    if (step !== 2) return;
    void startMicTest();
    return () => {
      void stopMicTest();
    };
  });

  function percent(db: number): number {
    return Math.max(0, Math.min(100, ((db + 80) / 80) * 100));
  }

  async function nextFromProfile() {
    await updateSettings({ name: name.trim() || 'User', about: about.trim() });
    step = 2;
  }

  async function finish() {
    await updateSettings({ onboardingDone: true });
    onfinish?.();
  }
</script>

<div class="screen">
  <div class="card panel">
    <div class="head">
      <h1>LanVoice</h1>
      <span class="dim">
        {#if step > 0}
          Шаг {step} из 2 — {step === 1 ? 'Профиль' : 'Устройства и звук'}
        {/if}
      </span>
      {#if onexit}
        <button class="btn small" onclick={onexit}>Выйти</button>
      {/if}
    </div>

    <div class="layout" class:welcome={step === 0}>
      <div class="form">
        {#if step === 0}
          <div class="welcome">
            <Logo height={72} animated />
            <h1 class="welcome-title">Добро пожаловать в LanVoice</h1>
            <p class="dim welcome-text">
              Голос, камера, демонстрация экрана и передача файлов по локальной сети — без
              облаков и регистрации.
            </p>
            <button class="btn primary welcome-btn" onclick={() => (step = 1)}>
              Начать настройку
            </button>
          </div>
        {:else if step === 1}
          <div class="profile">
            <AvatarPicker
              name={displayName}
              src={$settings.avatar}
              speaking={$meter.open}
              onchange={(avatar) => void updateSettings({ avatar })}
            />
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
              onpointerdown={requestCameraOnInteract}
              onfocus={requestCameraOnInteract}
              onchange={(e) => updateSettings({ cameraId: e.currentTarget.value })}
            >
              <option value="">По умолчанию</option>
              {#if cameraGranted}
                {#each $devices.cameras as d (d.deviceId)}<option value={d.deviceId}>{d.label || d.deviceId}</option>{/each}
              {/if}
            </select>
            {#if cameraRequesting}
              <div class="dim small-text">Запрашиваем доступ к камере…</div>
            {:else if cameraAccessDenied}
              <div class="dim small-text">
                Доступ к камере не получен. Нажмите на список ещё раз или разрешите
                камеру в настройках Windows.
              </div>
            {:else if !cameraGranted}
              <div class="dim small-text">
                Нажмите на этот список, чтобы разрешить доступ к камере, — после
                этого здесь появятся ваши камеры.
              </div>
            {/if}
          </label>

          <label>
            <span class="dim">Режим микрофона</span>
            <select class="input" value={$settings.micMode} onchange={(e) => updateSettings({ micMode: e.currentTarget.value as Settings['micMode'] })}>
              <option value="voice">Активация по голосу</option>
              <option value="ptt">Push-to-talk</option>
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
            <label>
              <span class="dim small-text">Порог активации: {$settings.voiceThresholdDb} дБ</span>
              <input
                type="range"
                min="-80"
                max="0"
                step="1"
                value={$settings.voiceThresholdDb}
                oninput={(e) => updateSettings({ voiceThresholdDb: Number(e.currentTarget.value) })}
              />
            </label>
            {#if $settings.micMode !== 'voice'}
              <div class="dim small-text">Порог работает в режиме «Активация по голосу».</div>
            {/if}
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

          <div class="actions">
            <button class="btn" onclick={() => (step = 1)}>Назад</button>
            <button class="btn primary" onclick={() => void finish()}>Завершить настройку</button>
          </div>
        {/if}
      </div>

      {#if step > 0}
        <aside class="side">
          <div class="preview">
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
        </div>

          {#if step === 2}
            <div class="hotkeys-side">
              <b>Горячие клавиши</b>
              <HotkeySettings />
            </div>
          {/if}
        </aside>
      {/if}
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
    grid-template-columns: minmax(0, 1fr) 260px;
    gap: 16px;
    align-items: start;
  }
  /* Welcome step: no side column, the greeting spans the whole card. */
  .layout.welcome {
    grid-template-columns: minmax(0, 1fr);
  }
  .welcome {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
    text-align: center;
    max-width: 440px;
    margin: 0 auto;
    padding: 24px 0 8px;
  }
  .welcome-title {
    margin: 0;
    font-size: 26px;
  }
  .welcome-text {
    margin: 0;
    font-size: 14px;
    line-height: 1.5;
  }
  .welcome-btn {
    min-width: 190px;
    margin-top: 8px;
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
  .box input[type='range'] {
    width: 100%;
    accent-color: var(--accent);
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
  .side {
    display: flex;
    flex-direction: column;
    gap: 16px;
    min-width: 0;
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
  .hotkeys-side {
    display: flex;
    flex-direction: column;
    gap: 12px;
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
</style>
