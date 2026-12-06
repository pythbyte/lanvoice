<script lang="ts">
  import { onMount } from 'svelte';
  import {
    refreshDevices,
    setMonitor,
    startMicTest,
    stopMicTest,
    updateSettings
  } from '../core/controller';
  import {
    normalizeSignalingUrl,
    resetAppToFirstRun,
    resolveScreenQuality,
    screenPresets,
    settings,
    type QualityPreset,
    type Settings
  } from '../core/settings';
  import { playSound } from '../core/sounds';
  import { capturing, devices, local, localStats, meter, monitor } from '../core/state';
  import { themes } from '../theme/themes';
  import AvatarPicker from './AvatarPicker.svelte';
  import HotkeySettings from './HotkeySettings.svelte';
  import Icon from './Icon.svelte';

  type Tab = 'profile' | 'audio' | 'keys' | 'stream' | 'look' | 'net';

  let { onclose, ondebugfirstrun }: { onclose: () => void; ondebugfirstrun?: () => void } =
    $props();

  const tabs: { id: Tab; label: string }[] = [
    { id: 'profile', label: 'Профиль' },
    { id: 'audio', label: 'Звук' },
    { id: 'keys', label: 'Клавиши' },
    { id: 'stream', label: 'Трансляция' },
    { id: 'look', label: 'Оформление' },
    { id: 'net', label: 'Сеть' }
  ];

  let modalEl = $state<HTMLDivElement>();
  let tab = $state<Tab>('profile');
  // HotkeySettings reports capture state so Escape cancels the capture
  // instead of closing this modal (see onKey below).
  let keysCapturing = $state(false);
  // Two-step confirmation for the destructive settings reset (debug box).
  let confirmReset = $state(false);

  const quality = $derived(resolveScreenQuality($settings));

  const FOCUSABLE =
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

  onMount(() => {
    void refreshDevices();
    const prevFocus = document.activeElement;
    modalEl?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    return () => {
      capturing.set(false);
      if (prevFocus instanceof HTMLElement) prevFocus.focus();
    };
  });

  function trapTab(e: KeyboardEvent): void {
    if (e.key !== 'Tab' || !modalEl) return;
    const items = [...modalEl.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (el) => el.getClientRects().length > 0
    );
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  $effect(() => {
    if (tab !== 'audio') return;
    void startMicTest();
    return () => {
      void stopMicTest();
    };
  });

  function percent(db: number): number {
    return Math.max(0, Math.min(100, ((db + 80) / 80) * 100));
  }

  // Escape closes the modal — unless HotkeySettings is capturing a key,
  // in which case Escape belongs to it (cancels the capture).
  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape' && !keysCapturing) onclose();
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
</script>

<svelte:window onkeydown={onKey} />

<div class="backdrop" role="presentation" onclick={onclose}>
  <div
    class="modal panel"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    bind:this={modalEl}
    onclick={(e) => e.stopPropagation()}
    onkeydown={trapTab}
  >
    <div class="head">
      <h2>Настройки</h2>
      <button class="btn small" onclick={onclose}>Закрыть</button>
    </div>

    <div class="tabs">
      {#each tabs as t (t.id)}
        <button class:active={tab === t.id} onclick={() => (tab = t.id)}>{t.label}</button>
      {/each}
    </div>

    <div class="content">
      {#if tab === 'profile'}
        <div class="profile">
          <AvatarPicker
            name={$settings.name}
            src={$settings.avatar}
            onchange={(avatar) => void updateSettings({ avatar })}
          />
        </div>

        <label>
          <span class="dim">Имя</span>
          <input class="input" value={$settings.name} maxlength="32" onchange={(e) => updateSettings({ name: e.currentTarget.value })} />
        </label>

        <label>
          <span class="dim">О себе</span>
          <input class="input" value={$settings.about} maxlength="120" placeholder="Коротко о себе" onchange={(e) => updateSettings({ about: e.currentTarget.value })} />
        </label>

        {#if ondebugfirstrun}
          <div class="box">
            <b>Отладка</b>
            <div class="dim small-text">
              Открыть мастер первичной настройки поверх текущего экрана, не сбрасывая
              сохранённый флаг пройденного онбординга. Правки имени, аватара и устройств
              применяются так же, как в обычном мастере.
            </div>
            <div>
              <button class="btn small" onclick={ondebugfirstrun}>
                Запустить первичную настройку
              </button>
            </div>
            <div class="dim small-text">
              Полный сброс: сохранённые настройки (профиль, устройства, горячие
              клавиши, TURN, тема) и локальная история чата будут забыты,
              приложение перезапустится, и со следующего запуска снова пойдёт
              мастер первичной настройки.
            </div>
            <div>
              <button
                class="btn small"
                onclick={() => (confirmReset ? resetAppToFirstRun() : (confirmReset = true))}
              >
                {confirmReset ? 'Точно сбросить всё? Нажмите ещё раз' : 'Сбросить всё и перезапустить'}
              </button>
              {#if confirmReset}
                <button class="btn small" onclick={() => (confirmReset = false)}>Отмена</button>
              {/if}
            </div>
          </div>
        {/if}

      {:else if tab === 'audio'}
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
        </label>

        <label>
          <span class="dim">Камера</span>
          <select class="input" value={$settings.cameraId} onchange={(e) => updateSettings({ cameraId: e.currentTarget.value })}>
            <option value="">По умолчанию</option>
            {#each $devices.cameras as d (d.deviceId)}<option value={d.deviceId}>{d.label || d.deviceId}</option>{/each}
          </select>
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
                {$meter.db <= -99 ? '−∞' : Math.round($meter.db)} дБ ·
                {$meter.open ? 'передаётся' : 'тишина'}
              {/if}
            </span>
          </div>
          <div class="meter">
            <div class="fill" class:hot={$meter.db >= $settings.voiceThresholdDb} style:width={`${percent($meter.db)}%`}></div>
            <div class="mark" style:left={`${percent($settings.voiceThresholdDb)}%`}></div>
          </div>

          <label>
            <span class="dim">Порог активации: {$settings.voiceThresholdDb} дБ</span>
            <input
              type="range"
              min="-80"
              max="0"
              step="1"
              value={$settings.voiceThresholdDb}
              oninput={(e) => updateSettings({ voiceThresholdDb: Number(e.currentTarget.value) })}
            />
          </label>
          <label>
            <span class="dim">Удержание после речи: {$settings.voiceHoldMs} мс</span>
            <input
              type="range"
              min="0"
              max="2000"
              step="50"
              value={$settings.voiceHoldMs}
              oninput={(e) => updateSettings({ voiceHoldMs: Number(e.currentTarget.value) })}
            />
          </label>
          <label>
            <span class="dim">Усиление микрофона: {Math.round($settings.micGain * 100)}%</span>
            <input
              type="range"
              min="0"
              max="3"
              step="0.05"
              value={$settings.micGain}
              oninput={(e) => updateSettings({ micGain: Number(e.currentTarget.value) })}
            />
          </label>
          {#if $settings.micMode !== 'voice'}
            <div class="dim small-text">Порог работает в режиме «Активация по голосу».</div>
          {/if}
        </div>

        <div class="box">
          <div class="row">
            <b>Проверка микрофона</b>
            <button class="btn small" class:primary={$monitor} disabled={!$local.micAvailable} onclick={() => setMonitor(!$monitor)}>
              <Icon name="headphones" size={14} />{$monitor ? 'Остановить' : 'Послушать себя'}
            </button>
          </div>
          <div class="dim small-text">
            Вы слышите звук так, как его услышат другие, с учётом порога и усиления. Используйте наушники, иначе возможен фидбэк.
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

        <label class="check">
          <input type="checkbox" checked={$settings.soundsEnabled} onchange={(e) => updateSettings({ soundsEnabled: e.currentTarget.checked })} />
          Звуки событий (подключение, сообщения, трансляции)
        </label>
        <label>
          <span class="dim">Громкость звуков: {Math.round($settings.soundVolume * 100)}%</span>
          <input
            type="range"
            min="0"
            max="1"
            step="0.05"
            disabled={!$settings.soundsEnabled}
            value={$settings.soundVolume}
            oninput={(e) => updateSettings({ soundVolume: Number(e.currentTarget.value) })}
          />
        </label>
        <div>
          <button class="btn small" disabled={!$settings.soundsEnabled} onclick={() => playSound('message')}>
            Проверить звук
          </button>
        </div>
      {:else if tab === 'keys'}
        <HotkeySettings oncapturingchange={(c) => (keysCapturing = c)} />
      {:else if tab === 'stream'}
        <label>
          <span class="dim">Качество трансляции экрана</span>
          <select class="input" value={$settings.screenPreset} onchange={(e) => setPreset(e.currentTarget.value as QualityPreset)}>
            {#each Object.entries(screenPresets) as [id, p] (id)}
              <option value={id}>{p.label} — {p.height}p, {p.fps} к/с, {p.bitrate / 1000} Мбит/с</option>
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
          Если источник или система не дают звук, трансляция начнётся без него (с уведомлением). Отключение во время трансляции сразу убирает звук у зрителей.
        </div>

        <div class="dim small-text">
          Сейчас: {quality.height > 0 ? `${quality.height}p` : 'исходное разрешение'}, {quality.fps} к/с, до {(quality.bitrate / 1_000_000).toFixed(1)} Мбит/с на зрителя. Изменения применяются сразу, в том числе во время трансляции.
          {#if $localStats.adaptLevel > 0}При плохой сети включена адаптация (уровень {$localStats.adaptLevel}): битрейт и разрешение снижены автоматически.{/if}
        </div>
      {:else if tab === 'net'}
        <div class="dim small-text">
          TURN-релей нужен для подключений вне локальной сети, где прямой путь
          невозможен (CGNAT, мобильный хотспот, симметричный NAT): голос, видео
          и P2P-сигналинг пойдут через релей, но останутся зашифрованы DTLS.
          Если поля пустые, TURN не используется — только прямые соединения.
          Свой сервер можно поднять на coturn, например:
          <code>turn:ваш.сервер:3478</code>
        </div>
        <label>
          <span class="dim">URL TURN-сервера</span>
          <input
            class="input"
            value={$settings.turnUrl}
            placeholder="turn:turn.example.com:3478"
            onchange={(e) => updateSettings({ turnUrl: e.currentTarget.value })}
          />
        </label>
        <label>
          <span class="dim">Логин TURN</span>
          <input
            class="input"
            value={$settings.turnUsername}
            placeholder="необязательно"
            onchange={(e) => updateSettings({ turnUsername: e.currentTarget.value })}
          />
        </label>
        <label>
          <span class="dim">Пароль TURN</span>
          <input
            class="input"
            type="password"
            value={$settings.turnPassword}
            placeholder="необязательно"
            onchange={(e) => updateSettings({ turnPassword: e.currentTarget.value })}
          />
        </label>
        <div class="dim small-text">
          Применяется к новым соединениям. Если обе стороны за жёстким NAT,
          свой TURN должен быть указан на обеих машинах.
        </div>
        <label>
          <span class="dim">Сервер сигналинга (для подключения по коду)</span>
          <input
            class="input"
            value={$settings.signalingUrl}
            placeholder="wss://lanvoice-signaling.fly.dev/signal"
            onchange={(e) => updateSettings({ signalingUrl: normalizeSignalingUrl(e.currentTarget.value) })}
          />
        </label>
        <div class="dim small-text">
          Через сервер сигналинга идут только служебные данные для установки соединения; голос,
          видео, чат и файлы ходят напрямую. Принимается wss:// (и ws:// для localhost).
        </div>
      {:else}
        <label>
          <span class="dim">Масштаб интерфейса</span>
          <select
            class="input"
            value={String($settings.uiScale)}
            onchange={(e) => updateSettings({ uiScale: Number(e.currentTarget.value) })}
          >
            <option value="0.75">75%</option>
            <option value="0.8">80%</option>
            <option value="0.85">85%</option>
            <option value="0.9">90%</option>
            <option value="0.95">95%</option>
            <option value="1">100%</option>
            <option value="1.05">105%</option>
            <option value="1.1">110%</option>
            <option value="1.15">115%</option>
            <option value="1.2">120%</option>
            <option value="1.25">125%</option>
          </select>
        </label>
        <div class="dim small-text">
          Масштаб применяется пропорционально ко всему интерфейсу. Минимальный размер окна растёт вместе с масштабом, чтобы элементы не сжимались и не перекрывались.
        </div>
        <div class="themes">
          {#each themes as t (t.id)}
            <button class="theme" class:sel={$settings.theme === t.id} onclick={() => updateSettings({ theme: t.id })}>
              <span class="preview">
                <span style:background={t.preview[0]}></span>
                <span style:background={t.preview[1]}></span>
                <span style:background={t.preview[2]}></span>
              </span>
              <span>{t.label}</span>
            </button>
          {/each}
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.5);
    display: grid;
    place-items: center;
    z-index: 10;
  }
  .modal {
    width: min(560px, calc(100vw - 32px));
    height: min(640px, 92vh);
    padding: 18px 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .head,
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  h2 {
    margin: 0;
  }
  .tabs {
    display: flex;
    gap: 4px;
    padding: 4px;
    background: var(--bg-input);
    border-radius: var(--radius);
    overflow-x: auto;
  }
  .tabs button {
    flex: 1;
    padding: 7px 10px;
    border: 0;
    background: transparent;
    border-radius: 8px;
    cursor: pointer;
    white-space: nowrap;
  }
  .tabs button.active {
    background: var(--accent);
    color: var(--accent-text);
  }
  .content {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding-right: 4px;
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
  input[type='range'] {
    width: 100%;
    accent-color: var(--accent);
  }
  .small-text {
    font-size: 12px;
  }
  .profile {
    display: flex;
    align-items: center;
    gap: 16px;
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
  .meter {
    position: relative;
    height: 14px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: 7px;
    overflow: hidden;
  }
  .fill {
    height: 100%;
    background: var(--text-dim);
    transition: width 0.05s linear;
  }
  .fill.hot {
    background: var(--speaking);
  }
  .mark {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 2px;
    margin-left: -1px;
    background: var(--danger);
  }
  .themes {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 10px;
  }
  .theme {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px;
    text-align: left;
    border: 2px solid var(--border);
    background: var(--bg-input);
    border-radius: var(--radius);
    cursor: pointer;
  }
  .theme:hover {
    border-color: var(--text-dim);
  }
  .theme.sel {
    border-color: var(--accent);
  }
  .preview {
    display: grid;
    grid-template-columns: 2fr 2fr 1fr;
    height: 34px;
    border-radius: 6px;
    overflow: hidden;
  }
</style>
