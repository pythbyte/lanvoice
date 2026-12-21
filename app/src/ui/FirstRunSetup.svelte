<script lang="ts">
  import { onMount } from 'svelte';
  import {
    ensureCameraPermission,
    ensureMicPermission,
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
  import { LANGUAGE_TITLE, LOCALES, tr } from '../core/i18n';

  // First-run wizard (Act 1): language choice, welcome screen, then one-by-one device
  // permissions (camera, then microphone — each click raises the native
  // WebView2 prompt while the app is dimmed behind a pointing arrow),
  // then profile, then devices/audio with a live preview of how others
  // will see you. Theme/scale come later, after the first join (see
  // ThemeWelcome).
  //
  // Optional callbacks: the settings debug button mounts the wizard as an
  // overlay over an already-completed onboarding (see App.svelte), where
  // finish() alone would not unmount it — onboardingDone is already true.
  let { onfinish, onexit }: { onfinish?: () => void; onexit?: () => void } = $props();

  let step = $state(0);
  let name = $state($settings.name);
  let about = $state($settings.about);

  const displayName = $derived(name.trim() || 'User');
  const stepTitle = $derived(
    step === 2 ? $tr('Разрешения') : step === 3 ? $tr('Профиль') : $tr('Устройства и звук')
  );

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

  // --- Permissions step (step 2), between welcome and profile ---------
  // Asked one by one: camera first, then microphone. While a request is
  // in flight (status 'requesting') the native WebView2 prompt is on
  // screen: the whole app is dimmed and only an arrow pointing up at
  // that prompt stays bright (see .perm-dim in the template). A denied
  // permission stays active so the user can retry or skip it — skipping
  // never blocks onboarding; access can be granted later in the room /
  // Windows settings.
  type PermKind = 'camera' | 'mic';
  type PermStatus = 'waiting' | 'requesting' | 'granted' | 'denied' | 'skipped';

  let cameraStatus = $state<PermStatus>('waiting');
  let micStatus = $state<PermStatus>('waiting');

  const permStatus = (kind: PermKind): PermStatus =>
    kind === 'camera' ? cameraStatus : micStatus;

  // The permission currently being asked: an earlier one that is still
  // waiting/requesting/denied wins, so grants advance the flow in order.
  const activePerm = $derived<PermKind | null>(
    cameraStatus === 'waiting' || cameraStatus === 'requesting' || cameraStatus === 'denied'
      ? 'camera'
      : micStatus === 'waiting' || micStatus === 'requesting' || micStatus === 'denied'
        ? 'mic'
        : null
  );
  const permRequesting = $derived(
    activePerm === 'camera'
      ? cameraStatus === 'requesting'
      : activePerm === 'mic'
        ? micStatus === 'requesting'
        : false
  );

  const permMeta: { kind: PermKind; icon: string; title: string; why: string }[] = [
    {
      kind: 'camera',
      icon: 'camera',
      title: 'Камера',
      why: 'Другие участники смогут видеть ваше видео, когда вы включите камеру в комнате.'
    },
    {
      kind: 'mic',
      icon: 'mic',
      title: 'Микрофон',
      why: 'Без микрофона вас не будут слышать в голосовой комнате.'
    }
  ];

  function permStatusText(kind: PermKind): string {
    switch (permStatus(kind)) {
      case 'granted':
        return $tr('Доступ разрешён');
      case 'skipped':
        return $tr('Пропущено — можно включить позже');
      case 'denied':
        return $tr('Доступ не получен');
      case 'requesting':
        return $tr('Ожидаем ответа в системном окне…');
      default:
        return activePerm === kind ? $tr('Нажмите «Разрешить»') : $tr('Следующим шагом');
    }
  }

  async function allowPermission(kind: PermKind) {
    if (kind === 'camera') {
      if (cameraStatus === 'requesting') return;
      cameraStatus = 'requesting';
      cameraStatus = (await ensureCameraPermission()) ? 'granted' : 'denied';
    } else {
      if (micStatus === 'requesting') return;
      micStatus = 'requesting';
      micStatus = (await ensureMicPermission()) ? 'granted' : 'denied';
    }
  }

  function skipPermission(kind: PermKind) {
    if (permStatus(kind) === 'requesting') return;
    if (kind === 'camera') cameraStatus = 'skipped';
    else micStatus = 'skipped';
  }

  // Permissions already granted earlier (e.g. the debug re-entry into
  // the wizard) show as granted instead of re-prompting.
  let permsPrechecked = false;
  $effect(() => {
    if (step !== 2 || permsPrechecked) return;
    permsPrechecked = true;
    void (async () => {
      for (const kind of ['camera', 'mic'] as const) {
        try {
          const state = (
            await navigator.permissions.query({
              name: (kind === 'camera' ? 'camera' : 'microphone') as PermissionName
            })
          ).state;
          if (state === 'granted') {
            if (kind === 'camera') cameraStatus = 'granted';
            else micStatus = 'granted';
          } else if (state === 'denied') {
            if (kind === 'camera') cameraStatus = 'denied';
            else micStatus = 'denied';
          }
        } catch {
          // Permissions API unavailable: leave 'waiting', the click path
          // (getUserMedia) still works.
        }
      }
    })();
  });

  onMount(() => {
    void refreshDevices();
  });

  // Mic test runs only while the audio step is visible.
  $effect(() => {
    if (step !== 4) return;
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
    step = 4;
  }

  async function finish() {
    await updateSettings({ onboardingDone: true });
    onfinish?.();
  }
</script>

<div class="screen">
  <div class="card panel">
    <div class="win-scroll stack">
    <div class="head">
      <h1>LanVoice</h1>
      <span class="dim">
        {#if step > 1}
          {$tr('Шаг {step} из 3 — {title}', { step: step - 1, title: stepTitle })}
        {/if}
      </span>
      {#if onexit}
        <button class="btn small" onclick={onexit}>{$tr('Выйти')}</button>
      {/if}
    </div>

    <div class="layout" class:welcome={step <= 2}>
      <div class="form">
        {#if step === 0}
          <div class="welcome lang-screen">
            <Logo height={72} animated />
            <h1 class="welcome-title">{LANGUAGE_TITLE}</h1>
            <div class="lang-list" role="radiogroup" aria-label={LANGUAGE_TITLE}>
              {#each LOCALES as item (item.id)}
                {@const active = $settings.language === item.id}
                <button
                  class="lang-item"
                  class:active
                  role="radio"
                  aria-checked={active}
                  lang={item.id}
                  onclick={() => void updateSettings({ language: item.id })}
                >
                  <span class="lang-name">{item.name}</span>
                  <span class="lang-check" aria-hidden="true">
                    {#if active}<Icon name="check" size={18} />{/if}
                  </span>
                </button>
              {/each}
            </div>
            <button class="btn primary welcome-btn" onclick={() => (step = 1)}>
              {$tr('Продолжить')}
            </button>
          </div>
        {:else if step === 1}
          <div class="welcome">
            <Logo height={72} animated />
            <h1 class="welcome-title">{$tr('Добро пожаловать в LanVoice')}</h1>
            <p class="dim welcome-text">
              {$tr('Голос, камера, демонстрация экрана и передача файлов по локальной сети и P2P — без облаков и регистрации.')}
            </p>
            <button class="btn primary welcome-btn" onclick={() => (step = 2)}>
              {$tr('Начать настройку')}
            </button>
            <button class="btn small perm-back" onclick={() => (step = 0)}>{$tr('Назад')}</button>
          </div>
        {:else if step === 2}
          <div class="welcome perm-screen">
            <h1 class="welcome-title">{$tr('Разрешения на устройства')}</h1>
            <p class="dim welcome-text">
              {$tr('LanVoice нужны камера и микрофон. Запросим их по очереди: на каждый нажмите «Разрешить» и в появившемся окне WebView тоже выберите «Разрешить». Любой доступ можно пропустить и включить позже.')}
            </p>

            <ul class="perm-list">
              {#each permMeta as item (item.kind)}
                {@const status = permStatus(item.kind)}
                <li
                  class="perm-item"
                  class:active={activePerm === item.kind}
                  class:done={status === 'granted' || status === 'skipped'}
                >
                  <span class="perm-icon"><Icon name={item.icon} size={20} /></span>
                  <span class="perm-meta">
                    <b>{$tr(item.title)}</b>
                    <span class="dim small-text">{$tr(item.why)}</span>
                    <span class="dim small-text">{permStatusText(item.kind)}</span>
                  </span>
                  <span class="perm-state" class:denied={status === 'denied'} aria-hidden="true">
                    {#if status === 'granted'}
                      <Icon name="check" size={18} />
                    {:else if status === 'skipped'}
                      <Icon name="minimize" size={18} />
                    {:else if status === 'denied'}
                      <Icon name="close" size={16} />
                    {/if}
                  </span>
                </li>
              {/each}
            </ul>

            {#if activePerm}
              {#if permStatus(activePerm) === 'denied'}
                <div class="dim small-text perm-denied">
                  {$tr('Доступ не получен. Нажмите «Разрешить» ещё раз или пропустите — если окно запроса больше не появляется, разрешите доступ в настройках Windows (камера/микрофон для этого приложения).')}
                </div>
              {/if}
              <div class="perm-actions">
                <button
                  class="btn primary welcome-btn"
                  disabled={permRequesting}
                  onclick={() => activePerm && void allowPermission(activePerm)}
                >
                  {$tr('Разрешить')}
                </button>
                <button
                  class="btn"
                  disabled={permRequesting}
                  onclick={() => activePerm && skipPermission(activePerm)}
                >
                  {$tr('Пропустить')}
                </button>
              </div>
            {:else}
              <div class="perm-actions">
                <button class="btn primary welcome-btn" onclick={() => (step = 3)}>
                  {$tr('Продолжить')}
                </button>
              </div>
            {/if}

            <button class="btn small perm-back" onclick={() => (step = 1)}>{$tr('Назад')}</button>
          </div>
        {:else if step === 3}
          <div class="profile">
            <AvatarPicker
              name={displayName}
              src={$settings.avatar}
              speaking={$meter.open}
              onchange={(avatar) => void updateSettings({ avatar })}
            />
          </div>

          <label>
            <span class="dim">{$tr('Ваше имя')}</span>
            <input class="input" bind:value={name} maxlength="32" placeholder={$tr('Как к вам обращаться')} />
          </label>
          <label>
            <span class="dim">{$tr('О себе (необязательно)')}</span>
            <input
              class="input"
              bind:value={about}
              maxlength="120"
              placeholder={$tr('Коротко о себе')}
              onchange={(e) => updateSettings({ about: e.currentTarget.value })}
            />
          </label>

          <div class="actions">
            <button class="btn primary" disabled={!name.trim()} onclick={() => void nextFromProfile()}>
              {$tr('Продолжить')}
            </button>
          </div>
        {:else}
          <label>
            <span class="dim">{$tr('Микрофон')}</span>
            <select class="input" value={$settings.micId} onchange={(e) => updateSettings({ micId: e.currentTarget.value })}>
              <option value="">{$tr('По умолчанию')}</option>
              {#each $devices.mics as d (d.deviceId)}<option value={d.deviceId}>{d.label || d.deviceId}</option>{/each}
            </select>
          </label>
          <label>
            <span class="dim">{$tr('Вывод звука')}</span>
            <select class="input" value={$settings.speakerId} onchange={(e) => updateSettings({ speakerId: e.currentTarget.value })}>
              <option value="">{$tr('По умолчанию')}</option>
              {#each $devices.speakers as d (d.deviceId)}<option value={d.deviceId}>{d.label || d.deviceId}</option>{/each}
            </select>
            <button class="btn small test-sound" onclick={() => playSound('connect')}>
              {$tr('Проверить звук')}
            </button>
          </label>
          <label>
            <span class="dim">{$tr('Камера')}</span>
            <select
              class="input"
              value={$settings.cameraId}
              onpointerdown={requestCameraOnInteract}
              onfocus={requestCameraOnInteract}
              onchange={(e) => updateSettings({ cameraId: e.currentTarget.value })}
            >
              <option value="">{$tr('По умолчанию')}</option>
              {#if cameraGranted}
                {#each $devices.cameras as d (d.deviceId)}<option value={d.deviceId}>{d.label || d.deviceId}</option>{/each}
              {/if}
            </select>
            {#if cameraRequesting}
              <div class="dim small-text">{$tr('Запрашиваем доступ к камере…')}</div>
            {:else if cameraAccessDenied}
              <div class="dim small-text">
                {$tr('Доступ к камере не получен. Нажмите на список ещё раз или разрешите камеру в настройках Windows.')}
              </div>
            {:else if !cameraGranted}
              <div class="dim small-text">
                {$tr('Нажмите на этот список, чтобы разрешить доступ к камере, — после этого здесь появятся ваши камеры.')}
              </div>
            {/if}
          </label>

          <label>
            <span class="dim">{$tr('Режим микрофона')}</span>
            <select class="input" value={$settings.micMode} onchange={(e) => updateSettings({ micMode: e.currentTarget.value as Settings['micMode'] })}>
              <option value="voice">{$tr('Активация по голосу')}</option>
              <option value="ptt">Push-to-talk</option>
            </select>
          </label>

          <div class="box">
            <div class="row">
              <b>{$tr('Уровень микрофона')}</b>
              <span class="dim">
                {#if !$local.micAvailable}
                  {$tr('микрофон недоступен')}
                {:else}
                  {$tr('{db} дБ ·', { db: $meter.db <= -99 ? '−∞' : Math.round($meter.db) })} {$meter.open ? $tr('передаётся') : $tr('тишина')}
                {/if}
              </span>
            </div>
            <div class="meter">
              <div class="fill" class:hot={$meter.db >= $settings.voiceThresholdDb} style:width={`${percent($meter.db)}%`}></div>
              <div class="mark" style:left={`${percent($settings.voiceThresholdDb)}%`}></div>
            </div>
            <label>
              <span class="dim small-text">{$tr('Порог активации: {voiceThresholdDb} дБ', { voiceThresholdDb: $settings.voiceThresholdDb })}</span>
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
              <div class="dim small-text">{$tr('Порог работает в режиме «Активация по голосу».')}</div>
            {/if}
            <div class="row">
              <span class="dim small-text">{$tr('Послушать себя (лучше в наушниках)')}</span>
              <button class="btn small" class:primary={$monitor} disabled={!$local.micAvailable} onclick={() => setMonitor(!$monitor)}>
                <Icon name="headphones" size={14} />{$monitor ? $tr('Остановить') : $tr('Послушать себя')}
              </button>
            </div>
          </div>

          <label class="check">
            <input type="checkbox" checked={$settings.echoCancellation} onchange={(e) => updateSettings({ echoCancellation: e.currentTarget.checked })} />
            {$tr('Эхоподавление')}
            <span class="for-speakers">{$tr('Для колонок')}</span>
          </label>
          <label class="check">
            <input type="checkbox" checked={$settings.noiseSuppression} onchange={(e) => updateSettings({ noiseSuppression: e.currentTarget.checked })} />
            {$tr('Шумоподавление')}
          </label>
          <label class="check">
            <input type="checkbox" checked={$settings.autoGain} onchange={(e) => updateSettings({ autoGain: e.currentTarget.checked })} />
            {$tr('Автоусиление')}
          </label>

          <div class="actions">
            <button class="btn" onclick={() => (step = 3)}>{$tr('Назад')}</button>
            <button class="btn primary" onclick={() => void finish()}>{$tr('Завершить настройку')}</button>
          </div>
        {/if}
      </div>

      {#if step >= 3}
        <aside class="side">
          <div class="preview">
          <span class="dim small-text">{$tr('Так вас видят другие')}</span>
          <div class="mock-row">
            <Avatar name={displayName} src={$settings.avatar} size={34} speaking={$meter.open} />
            <span class="mock-name">{displayName}</span>
          </div>
          {#if about.trim()}
            <div class="dim small-text mock-about">{about.trim()}</div>
          {/if}
          <div class="mock-bubble">
            <b>{displayName}</b>
            <div>{$tr('Привет! Это тестовое сообщение.')}</div>
          </div>
        </div>

          {#if step === 4}
            <div class="hotkeys-side">
              <b>{$tr('Горячие клавиши')}</b>
              <HotkeySettings />
            </div>
          {/if}
        </aside>
      {/if}
    </div>
    </div>
  </div>

  <!-- While getUserMedia is pending, the native WebView2 permission
       prompt sits outside the DOM on top of everything. Dim the whole
       app behind it; the arrow (bright, above the dim) points up at
       that prompt so the user knows where to look/click. -->
  {#if permRequesting}
    <div class="perm-dim" aria-hidden="true">
      <div class="perm-arrow">
        <svg class="perm-arrow-svg" width="76" height="104" viewBox="0 0 76 104" fill="none">
          <path
            d="M38 6 L70 42 L50 42 L50 98 L26 98 L26 42 L6 42 Z"
            fill="var(--bg)"
            stroke="var(--accent)"
            stroke-width="3"
            stroke-linejoin="round"
          />
        </svg>
        <span>{$tr('Разрешите доступ в окне выше')}</span>
      </div>
    </div>
  {/if}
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
    /* Frame clips; .win-scroll inside does the scrolling (see theme.css). */
    overflow: hidden;
    padding: 20px;
    display: flex;
    flex-direction: column;
  }
  .stack {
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
  .lang-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: min(320px, 100%);
  }
  .lang-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 16px;
    font: inherit;
    font-size: 16px;
    color: var(--text);
    text-align: left;
    cursor: pointer;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-input);
    transition: border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;
  }
  .lang-item:hover {
    border-color: var(--accent);
  }
  .lang-item.active {
    border-color: var(--accent);
    box-shadow: 0 0 0 1px var(--accent);
  }
  .lang-check {
    flex: none;
    width: 20px;
    height: 20px;
    display: grid;
    place-items: center;
    color: var(--accent);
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
  .for-speakers {
    flex: none;
    font-size: 10.5px;
    font-weight: 700;
    line-height: 1;
    padding: 3px 7px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent);
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    color: var(--accent);
    white-space: nowrap;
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
  /* --- Permissions step ------------------------------------------------- */
  .perm-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
    width: 100%;
    text-align: left;
  }
  .perm-item {
    display: flex;
    gap: 12px;
    align-items: flex-start;
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-input);
    opacity: 0.6;
    transition: opacity 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease;
  }
  .perm-item.active {
    opacity: 1;
    border-color: var(--accent);
    box-shadow: 0 0 0 1px var(--accent);
  }
  .perm-item.done {
    opacity: 0.85;
  }
  .perm-icon {
    flex: none;
    width: 40px;
    height: 40px;
    display: grid;
    place-items: center;
    border-radius: 50%;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    color: var(--text);
  }
  .perm-item.active .perm-icon {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
  }
  .perm-meta {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .perm-state {
    flex: none;
    width: 24px;
    height: 24px;
    display: grid;
    place-items: center;
    color: var(--accent);
  }
  .perm-state.denied {
    color: var(--danger);
  }
  .perm-actions {
    display: flex;
    gap: 10px;
    flex-wrap: wrap;
    justify-content: center;
    align-items: center;
  }
  .perm-actions .welcome-btn {
    min-width: 160px;
    margin-top: 0;
  }
  .perm-denied {
    max-width: 400px;
  }
  /* --- Native WebView prompt in flight: dim all, arrow stays bright ----- */
  .perm-dim {
    position: fixed;
    inset: 0;
    z-index: 1000;
    background: rgba(0, 0, 0, 0.74);
    backdrop-filter: blur(3px) grayscale(45%);
  }
  .perm-arrow {
    position: absolute;
    /* The native WebView2 prompt always sits in the top-left corner,
       so the arrow hangs under it, pointing straight up at it. Static
       (no bounce), lowered a bit for a clearer gap from the prompt.
       `left` targets the prompt's right-hand «Разрешить» button, not the
       prompt centre — at ~184px the tip landed on «Не разрешать». */
    top: 190px;
    left: 250px;
    transform: translateX(-50%);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    pointer-events: none;
  }
  .perm-arrow-svg {
    filter: drop-shadow(0 6px 18px rgba(0, 0, 0, 0.65));
  }
  .perm-arrow span {
    color: #ffffff;
    font-size: 15px;
    font-weight: 700;
    white-space: nowrap;
    text-shadow: 0 2px 10px rgba(0, 0, 0, 0.85);
  }
  .form > * {
    animation: lv-rise-in 0.34s var(--ease-out) backwards;
  }
  .form > :nth-child(2) {
    animation-delay: 0.04s;
  }
  .form > :nth-child(3) {
    animation-delay: 0.08s;
  }
  .form > :nth-child(4) {
    animation-delay: 0.12s;
  }
  .form > :nth-child(5) {
    animation-delay: 0.16s;
  }
  .form > :nth-child(n + 6) {
    animation-delay: 0.2s;
  }
</style>
