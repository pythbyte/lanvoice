<script lang="ts">
  import { cubicIn } from 'svelte/easing';
  import { fade, scale } from 'svelte/transition';
  import { ms } from './motion';
  import { onMount, untrack } from 'svelte';
  import {
    refreshDevices,
    setMonitor,
    startMicTest,
    stopMicTest,
    updateSettings
  } from '../core/controller';
  import { resetAppToFirstRun, settings, type Settings } from '../core/settings';
  import { playSound } from '../core/sounds';
  import { capturing, devices, local, meter, monitor } from '../core/state';
  import { themes } from '../theme/themes';
  import { logoutAccount, syncAccountProfile } from '../core/account';
  import AccountAuth from './AccountAuth.svelte';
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
  // Account section (profile tab): inline login/register form toggle
  // and the transient "ID copied" affordance.
  let authOpen = $state(false);
  let authMode = $state<'register' | 'login'>('register');
  let idCopied = $state(false);

  async function logoutFromSettings() {
    await logoutAccount();
    await updateSettings({ accountUserId: '', accountUsername: '', accountEmail: '' });
    authOpen = false;
  }

  async function onAccountAuthSuccess() {
    authOpen = false;
    try {
      await syncAccountProfile();
    } catch {
      // Metadata sync retries on the next profile edit.
    }
  }

  async function copyAccountId() {
    try {
      await navigator.clipboard.writeText($settings.accountUserId);
      idCopied = true;
      window.setTimeout(() => (idCopied = false), 1500);
    } catch {
      // Clipboard unavailable in this WebView: the ID stays selectable.
    }
  }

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

</script>

<svelte:window onkeydown={onKey} />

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

        <!-- Account: global user_id, logout, and the inline
             login/register window for guests (same AccountAuth form
             as the first-run wizard). -->
        <div class="box">
          <b>Аккаунт</b>
          {#if $settings.accountUserId}
            <div class="row">
              <span>@{$settings.accountUsername || 'аккаунт'}</span>
              {#if $settings.accountEmail}
                <span class="dim small-text">{$settings.accountEmail}</span>
              {/if}
            </div>
            <div class="account-id">
              <span class="dim small-text">ID</span>
              <code>{$settings.accountUserId}</code>
              <button class="btn small" onclick={() => void copyAccountId()}>
                {idCopied ? 'Скопировано' : 'Копировать'}
              </button>
            </div>
            <div class="dim small-text">
              Глобальный идентификатор один на всех устройствах: по нему вас узнают
              в чате и на сцене в любой комнате. Имя, «о себе» и хеш аватарки
              синхронизируются с сервером; сама аватарка хранится на этом устройстве.
              После выхода идентификатором снова станет локальный ID этого устройства.
            </div>
            <div>
              <button class="btn small" onclick={() => void logoutFromSettings()}>
                Выйти из аккаунта
              </button>
            </div>
          {:else}
            <div class="dim small-text">
              Без аккаунта вы гость с локальным идентификатором этого устройства:
              профиль не переносится на другие устройства. Войдите или
              зарегистрируйтесь, чтобы получить глобальный ID.
            </div>
            {#if !authOpen}
              <div>
                <button class="btn small" onclick={() => (authOpen = true)}>
                  Войти или зарегистрироваться
                </button>
              </div>
            {:else}
              <div class="auth-tabs">
                <button
                  class="btn small"
                  class:primary={authMode === 'register'}
                  onclick={() => (authMode = 'register')}
                >
                  Регистрация
                </button>
                <button
                  class="btn small"
                  class:primary={authMode === 'login'}
                  onclick={() => (authMode = 'login')}
                >
                  Вход
                </button>
              </div>
              <AccountAuth
                mode={authMode}
                displayName={$settings.name}
                onSuccess={onAccountAuthSuccess}
              />
              <div>
                <button class="btn small" onclick={() => (authOpen = false)}>Отмена</button>
              </div>
            {/if}
          {/if}
        </div>

        <label class="check">
          <input type="checkbox" checked={$settings.developerMode} onchange={(e) => { updateSettings({ developerMode: e.currentTarget.checked }); confirmReset = false; }} />
          Режим разработчика
        </label>
        <div class="dim small-text">
          Показывает отладочные элементы: кнопки «Диагностика» на экране подключения
          и в диалоге приглашения друга, а также блок «Отладка» ниже (запуск
          первичной настройки и полный сброс профиля).
        </div>

        {#if ondebugfirstrun && $settings.developerMode}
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
          Звуки событий (подключение, сообщения, трансляции, переключение каналов)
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
        <div class="dim small-text">
          Масштаб применяется пропорционально ко всему интерфейсу. Минимальный размер окна растёт вместе с масштабом, чтобы элементы не сжимались и не перекрывались.
        </div>
        <div class="box">
          <b>Оверлей участников</b>
          <div class="dim small-text">
            Небольшое окно с аватарками и статусами участников текущего канала
            поверх игр и приложений. Видео в оверлее нет — только аватарки,
            говорящий подсвечивается.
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
          {#if $settings.developerMode}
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
          <div class="dim small-text">
            Горячую клавишу вкл/выкл оверлея можно переназначить в разделе
            «Клавиши». Работает поверх оконного и «безрамочного
            полноэкранного» режимов игр. Поверх эксклюзивного
            полноэкранного режима внешнее окно нарисовать нельзя — в игре
            выберите режим без рамки.
          </div>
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
  .account-id {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .account-id code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    overflow-wrap: anywhere;
    user-select: all;
  }
  .auth-tabs {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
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
