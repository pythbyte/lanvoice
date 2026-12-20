<script lang="ts">
  import { cubicIn } from 'svelte/easing';
  import { fade, scale } from 'svelte/transition';
  import { ms } from './motion';
  import { onMount, untrack } from 'svelte';
  import {
    forceReconnect,
    getDefaultDownloadDir,
    pickDownloadDir,
    refreshDevices,
    setMonitor,
    startMicTest,
    stopMicTest,
    updateSettings
  } from '../core/controller';
  import { ipc } from '../core/ipc';
  import { experimentalFeaturesEnabled, resetAppToFirstRun, settings, type Settings } from '../core/settings';
  import { debugKeyPresent } from '../core/debug';
  import { playSound } from '../core/sounds';
  import { capturing, devices, local, meter, monitor, session } from '../core/state';
  import { themes } from '../theme/themes';
  import AvatarPicker from './AvatarPicker.svelte';
  import HotkeySettings from './HotkeySettings.svelte';
  import Icon from './Icon.svelte';

  type Tab = 'profile' | 'audio' | 'keys' | 'look' | 'net';

  let {
    onclose,
    ondebugfirstrun,
    profileOnly = false
  }: { onclose: () => void; ondebugfirstrun?: () => void; profileOnly?: boolean } = $props();

  const tabs: { id: Tab; label: string }[] = [
    { id: 'audio', label: 'Звук' },
    { id: 'keys', label: 'Клавиши' },
    { id: 'look', label: 'Оформление' },
    { id: 'profile', label: 'Профиль' },
    { id: 'net', label: 'Сеть' }
  ];

  let modalEl = $state<HTMLDivElement>();
  // Opened from the own participant card: profile fields only, no tabs.
  // (Initial value only — the modal remounts on every open.)
  let tab = $state<Tab>(untrack(() => (profileOnly ? 'profile' : 'audio')));
  // HotkeySettings reports capture state so Escape cancels the capture
  // instead of closing this modal (see onKey below).
  let keysCapturing = $state(false);
  // Two-step confirmation for the destructive settings reset (debug box).
  let confirmReset = $state(false);
  // Built-in download folder, shown in Профиль while no custom one is set.
  let defaultDir = $state('');
  // Experimental Windows font picker (Оформление tab): families are
  // fetched lazily the first time the experimental gate opens, once
  // per modal mount (the modal remounts on every open).
  const experimentalOn = $derived(experimentalFeaturesEnabled($settings));
  // Settings → «Сеть»: manual reconnect needs a live WebSocket session
  // (P2P room-code sessions cannot re-pair by themselves).
  const canReconnect = $derived($session.status === 'online' && $session.addr !== 'p2p');
  const reconnectHint = $derived(
    $session.status === 'reconnecting'
      ? 'Переподключение уже идёт — можно дождаться его или отключиться кнопкой в комнате.'
      : $session.status === 'online'
        ? 'В P2P-комнатах по коду переподключение недоступно: выйдите и зайдите заново.'
        : 'Доступно, когда вы находитесь в комнате.'
  );
  let systemFonts = $state<string[]>([]);
  let fontsStatus = $state<'idle' | 'loading' | 'done' | 'error'>('idle');
  $effect(() => {
    if (!experimentalOn || fontsStatus !== 'idle') return;
    fontsStatus = 'loading';
    void ipc
      .listFonts()
      .then((fonts) => {
        systemFonts = fonts;
        fontsStatus = 'done';
      })
      .catch(() => {
        fontsStatus = 'error';
      });
  });

  const FOCUSABLE =
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

  onMount(() => {
    void refreshDevices();
    void getDefaultDownloadDir().then((d) => (defaultDir = d));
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

</script>

<svelte:window onkeydown={onKey} />

<div
  class="backdrop"
  role="presentation"
  out:fade|global={{ duration: ms(160) }}
>
  <div
    class="modal panel"
    out:scale|global={{ start: 0.96, duration: ms(160), easing: cubicIn }}
    role="dialog"
    aria-modal="true"
    tabindex="-1"
    bind:this={modalEl}
    onclick={(e) => e.stopPropagation()}
    onkeydown={trapTab}
  >
    <div class="head">
      <h2>{profileOnly ? 'Профиль' : 'Настройки'}</h2>
      <button class="icon-btn small" title="Закрыть" aria-label="Закрыть" onclick={onclose}>
        <Icon name="close" size={16} />
      </button>
    </div>

    {#if !profileOnly}
      <div class="tabs">
        {#each tabs as t (t.id)}
          <button class:active={tab === t.id} onclick={() => (tab = t.id)}>{t.label}</button>
        {/each}
      </div>
    {/if}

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

        <label>
          <span class="dim">Папка загрузок</span>
          <span class="dl-row">
            <input
              class="input"
              readonly
              value={$settings.downloadDir || defaultDir}
              placeholder="Downloads/LanVoice"
              title={$settings.downloadDir || defaultDir}
            />
            <button class="btn small" onclick={() => void pickDownloadDir()}>Выбрать…</button>
            {#if $settings.downloadDir}
              <button class="btn small" onclick={() => void updateSettings({ downloadDir: '' })}>
                По умолчанию
              </button>
            {/if}
          </span>
        </label>
        <div class="dim small-text">
          Сюда сохраняются входящие файлы. Если папка не выбрана, используется
          встроенная папка Downloads/LanVoice. Изменение применяется к новым
          загрузкам.
        </div>

        {#if $debugKeyPresent}
          <label class="check">
            <input type="checkbox" checked={$settings.developerMode} onchange={(e) => { updateSettings({ developerMode: e.currentTarget.checked }); confirmReset = false; }} />
            Режим разработчика
          </label>
          <div class="dim small-text">
            Показывает отладочные элементы: кнопки «Диагностика» на экране подключения
            и в диалоге приглашения друга, а также блок «Отладка» ниже (запуск
            первичной настройки и полный сброс профиля). Работает только при наличии
            файла debug.key рядом с exe приложения.
          </div>
        {/if}

        {#if $debugKeyPresent && $settings.developerMode}
          <label class="check">
            <input type="checkbox" checked={$settings.experimentalFeatures} onchange={(e) => updateSettings({ experimentalFeatures: e.currentTarget.checked })} />
            Экспериментальные функции
          </label>
          <div class="dim small-text">
            Включает недоработанные возможности: интеграцию YouTube-плеера
            общей музыки канала (кнопка «Музыка» в панели управления и вкладка
            «Музыка» в чате) и выбор системного шрифта интерфейса во вкладке
            «Оформление». Пока флаг выключен, YouTube-интеграция скрыта и не
            запускается: плеер не играет, а yt-dlp не загружается.
          </div>
        {/if}

        {#if ondebugfirstrun && $debugKeyPresent && $settings.developerMode}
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
          <span class="for-speakers">Для колонок</span>
        </label>
        <label class="check">
          <input type="checkbox" checked={$settings.noiseSuppression} onchange={(e) => updateSettings({ noiseSuppression: e.currentTarget.checked })} />
          Шумоподавление
        </label>
        <label class="check">
          <input type="checkbox" checked={$settings.autoGain} onchange={(e) => updateSettings({ autoGain: e.currentTarget.checked })} />
          Автоусиление
        </label>

        <div class="sounds-row">
          <label
            class="check sounds-check"
            title="Звуки событий (подключение, сообщения, трансляции, переключение каналов)"
          >
            <input type="checkbox" checked={$settings.soundsEnabled} onchange={(e) => updateSettings({ soundsEnabled: e.currentTarget.checked })} />
            <span>Звуки событий</span>
          </label>
          <input
            class="sounds-vol"
            type="range"
            aria-label="Громкость звуков"
            min="0"
            max="1"
            step="0.05"
            disabled={!$settings.soundsEnabled}
            value={$settings.soundVolume}
            oninput={(e) => updateSettings({ soundVolume: Number(e.currentTarget.value) })}
          />
          <span class="dim small-text sounds-vol-value" class:off={!$settings.soundsEnabled}
            >{Math.round($settings.soundVolume * 100)}%</span
          >
          <button class="btn small" disabled={!$settings.soundsEnabled} onclick={() => playSound('message')}>
            Проверить звук
          </button>
        </div>
      {:else if tab === 'keys'}
        <HotkeySettings showHints={false} oncapturingchange={(c) => (keysCapturing = c)} />
      {:else if tab === 'net'}
        <label class="check">
          <input
            type="checkbox"
            checked={$settings.localNetworkOnly}
            onchange={(e) => updateSettings({ localNetworkOnly: e.currentTarget.checked })}
          />
          Только локальная сеть
        </label>
        <div class="dim small-text">
          Ничего не уходит за пределы вашей сети: без STUN-серверов Google, Tencent и Xiaomi, без
          сервера сигналинга и без онлайн-комнат по коду. Работают комнаты в локальной сети и по
          VPN. Применяется к новым соединениям.
        </div>
        {#if !$settings.localNetworkOnly}
          <label class="check">
            <input
              type="checkbox"
              checked={$settings.allowHostHandover}
              onchange={(e) => updateSettings({ allowHostHandover: e.currentTarget.checked })}
            />
            Разрешить мне принимать роль хоста
          </label>
          <div class="dim small-text">
            Когда хост выйдет из комнаты по коду, на этом компьютере может запуститься
            сервер, доступный в локальной сети. У комнаты появится новый код.
            Публичная комната останется публичной.
          </div>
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
        {/if}
        <div>
          <button
            class="btn"
            disabled={!canReconnect}
            onclick={() => void forceReconnect()}
          >
            <Icon name="refresh" size={15} />
            {$session.status === 'reconnecting' ? 'Переподключение…' : 'Переподключиться'}
          </button>
          {#if !canReconnect}
            <div class="dim small-text" style="margin-top:6px">{reconnectHint}</div>
          {/if}
        </div>
      {:else}
        <label>
          <span class="dim">Масштаб интерфейса: {Math.round($settings.uiScale * 100)}%</span>
          <input
            type="range"
            min="75"
            max="125"
            step="5"
            value={Math.round($settings.uiScale * 100)}
            oninput={(e) => updateSettings({ uiScale: Number(e.currentTarget.value) / 100 })}
          />
        </label>
        <div class="box">
          <b>Оверлей участников</b>
          <div class="dim small-text">
            Небольшое окно с аватарками и статусами участников текущего канала
            поверх игр и приложений.
          </div>
          <label>
            <span class="dim">Позиция</span>
            <select class="input" value={$settings.overlayPosition} onchange={(e) => updateSettings({ overlayPosition: e.currentTarget.value as Settings['overlayPosition'] })}>
              <option value="top-left">Сверху слева</option>
              <option value="top-right">Сверху справа</option>
              <option value="bottom-left">Снизу слева</option>
              <option value="bottom-right">Снизу справа</option>
            </select>
          </label>
          <label class="check">
            <input type="checkbox" checked={$settings.overlayAlwaysVisible} onchange={(e) => updateSettings({ overlayAlwaysVisible: e.currentTarget.checked })} />
            Отображать всегда
          </label>
          {#if $debugKeyPresent && $settings.developerMode}
            <label class="check">
              <input type="checkbox" checked={$settings.overlayClickThrough} onchange={(e) => updateSettings({ overlayClickThrough: e.currentTarget.checked })} />
              Пропускать клики мыши (click-through)
            </label>
            <div class="dim small-text">
              Включено: мышь проходит сквозь оверлей в игру. Выключено: оверлей
              можно перетаскивать за верхнюю полоску.
            </div>
          {/if}
          <label>
            <!-- Stored as opacity (0.4..1); the slider speaks transparency
                 (0..60%), so right = more transparent, as labeled. -->
            <span class="dim">Прозрачность фона: {Math.round((1 - $settings.overlayOpacity) * 100)}%</span>
            <input
              type="range"
              min="0"
              max="60"
              step="2"
              value={Math.round((1 - $settings.overlayOpacity) * 100)}
              oninput={(e) => updateSettings({ overlayOpacity: 1 - Number(e.currentTarget.value) / 100 })}
            />
          </label>
        </div>
        <div class="themes">
          {#each themes as t (t.id)}
            <button class="theme" class:sel={$settings.theme === t.id} onclick={() => updateSettings({ theme: t.id })}>
              <span class="preview">
                <span style:background={t.preview[0]}></span>
                <span style:background={t.preview[1]}></span>
                <span style:background={t.preview[2]}></span>
              </span>
              <span>{t.label}</span><small class="scheme">{t.scheme}</small>
            </button>
          {/each}
        </div>
        {#if experimentalOn}
          <div class="box">
            <label>
              <span class="dim">Шрифт интерфейса</span>
              <select
                class="input"
                value={$settings.uiFont}
                disabled={fontsStatus === 'loading' || fontsStatus === 'error'}
                onchange={(e) => updateSettings({ uiFont: e.currentTarget.value })}
              >
                <option value="">По умолчанию</option>
                {#each systemFonts as f (f)}
                  <option value={f} style:font-family={`"${f}", sans-serif`}>{f}</option>
                {/each}
                {#if $settings.uiFont && !systemFonts.includes($settings.uiFont)}
                  <option value={$settings.uiFont}>{$settings.uiFont} (не найден в системе)</option>
                {/if}
              </select>
            </label>
            <div class="dim small-text">
              {#if fontsStatus === 'loading'}
                Загружаем шрифты Windows…
              {:else if fontsStatus === 'error'}
                Не удалось получить список шрифтов Windows.
              {:else}
                Применяется ко всему интерфейсу сразу, включая оверлей. Шрифт из
                списка может ломать вёрстку отдельных элементов — это
                экспериментальная функция.
              {/if}
            </div>
          </div>
        {/if}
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
    /* No scrollbar-gutter here (see .win-scroll in theme.css): a stable
       gutter would shift every field left even on tabs that fit without
       scrolling. The 6px paddings below stay symmetric instead. */
    display: flex;
    flex-direction: column;
    gap: 14px;
    /* Breathing room for the focus glow (box-shadow spread 3px, outline
       2px + 2px offset): this scroll container clips descendants at its
       padding box, and with no left padding the glow was cut off on the
       left edge of full-width fields. */
    padding: 6px 6px 14px;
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
  input[type='range'] {
    width: 100%;
    accent-color: var(--accent);
  }
  /* Event sounds: checkbox + volume slider + test button on one line. */
  .sounds-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }
  .sounds-check {
    flex: none;
  }
  .sounds-vol {
    flex: 1 1 120px;
    min-width: 80px;
    width: auto;
  }
  .sounds-vol-value {
    flex: none;
    min-width: 38px;
    text-align: right;
  }
  .sounds-vol-value.off {
    opacity: 0.45;
  }
  .small-text {
    font-size: 12px;
  }
  .dl-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .dl-row .input {
    flex: 1;
    min-width: 0;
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
    position: relative;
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
  .scheme {
    position:absolute; top:10px; right:10px; font-size:10px; line-height:16px;
    color:#fff; background:#111827cb; border-radius:5px; padding-inline:5px;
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
