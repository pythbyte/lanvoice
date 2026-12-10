<script lang="ts">
  import { onMount } from 'svelte';
  import {
    enqueueMusic,
    musicControl,
    setMusicListening,
    setMusicVolume
  } from '../core/controller';
  import { ipc, type YtVideo } from '../core/ipc';
  import { musicExpectedPosition } from '../core/music';
  import type { MusicItem } from '../core/bindings';
  import { settings } from '../core/settings';
  import {
    musicError,
    musicListening,
    musicMiniPlayer,
    musicPlayerDiag,
    musicState,
    session
  } from '../core/state';
  import Icon from './Icon.svelte';

  let query = $state('');
  let results = $state<YtVideo[]>([]);
  let busy = $state(false);
  let error = $state<string | null>(null);
  let nowTick = $state(Date.now());

  onMount(() => {
    const timer = window.setInterval(() => (nowTick = Date.now()), 250);
    return () => window.clearInterval(timer);
  });

  const current = $derived($musicState?.current ?? null);
  const queue = $derived($musicState?.queue ?? []);
  const playing = $derived($musicState?.status === 'playing');
  const paused = $derived($musicState?.status === 'paused');

  // `nowTick` reads make the derived position advance between broadcasts.
  const position = $derived.by(() => {
    void nowTick;
    if (!$musicState?.current) return 0;
    const p = musicExpectedPosition($musicState);
    return Math.min(Math.max(0, p), $musicState.current.duration_sec);
  });
  const progress = $derived(
    current && current.duration_sec > 0 ? (position / current.duration_sec) * 100 : 0
  );

  const isAdmin = $derived($session.admin);
  function isAuthor(item: MusicItem): boolean {
    return (
      item.requested_by === $session.meId ||
      (!!item.requested_by_client_id && item.requested_by_client_id === $settings.clientId)
    );
  }
  function canSkipCurrent(): boolean {
    return !!current && (isAdmin || isAuthor(current));
  }

  function playerLabel(code: number | null | undefined): string {
    switch (code) {
      case 1:
        return 'играет';
      case 2:
        return 'пауза';
      case 3:
        return 'буферизация';
      case 5:
        return 'готов (cued)';
      case 0:
        return 'конец';
      case -1:
        return 'не начат';
      default:
        return '—';
    }
  }

  const playerState = $derived($musicPlayerDiag?.state ?? null);
  const playerBlocked = $derived(playing && playerState === 2);

  function fmt(sec: number): string {
    const s = Math.max(0, Math.round(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${String(r).padStart(2, '0')}`;
  }

  function thumb(videoId: string): string {
    return `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  }

  function addVideo(v: YtVideo): void {
    enqueueMusic(v);
  }

  async function submitSearch(): Promise<void> {
    const q = query.trim();
    if (!q || busy) return;
    busy = true;
    error = null;
    try {
      if (/^(https?:\/\/)?(www\.)?(youtube\.com|youtu\.be|music\.youtube\.com)\//i.test(q) || q.startsWith('http')) {
        const video = await ipc.ytResolve(q);
        enqueueMusic(video);
        query = '';
        results = [];
      } else {
        results = await ipc.ytSearch(q);
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      results = [];
    } finally {
      busy = false;
    }
  }
</script>

<div class="mu">
  <div class="mu-search">
    <input
      class="input"
      type="text"
      placeholder="Поиск или ссылка на YouTube…"
      bind:value={query}
      disabled={busy}
      onkeydown={(e) => e.key === 'Enter' && void submitSearch()}
    />
    <button class="btn small" disabled={busy || !query.trim()} onclick={() => void submitSearch()}>
      {busy ? '…' : 'Найти'}
    </button>
  </div>
  <div class="dim small-text">
    Ссылку можно просто вставить сюда и нажать Enter — видео добавится в очередь.
  </div>

  {#if error}
    <div class="mu-error">{error}</div>
  {/if}
  {#if $musicError}
    <div class="mu-error">{$musicError}</div>
  {/if}

  {#if current}
    <div class="mu-now">
      <img class="mu-thumb" src={thumb(current.video_id)} alt="" />
      <div class="mu-now-main">
        <div class="mu-title" title={current.title}>{current.title}</div>
        <div class="dim small-text">
          Заказал: {current.requested_by_name || '—'} · {fmt(position)} / {fmt(current.duration_sec)}
          {#if paused}· пауза{/if}
        </div>
        <div class="mu-progress"><span style="width:{progress}%"></span></div>
        <div class="mu-controls">
          <button
            class="btn small primary"
            onclick={() => setMusicListening(!$musicListening)}
          >
            <Icon name={$musicListening ? 'pause' : 'play'} size={14} />
            {$musicListening ? 'Не слушать' : 'Слушать'}
          </button>
          {#if isAdmin && playing}
            <button class="icon-btn" title="Пауза" onclick={() => musicControl('pause')}>
              <Icon name="pause" size={16} />
            </button>
          {/if}
          {#if isAdmin && paused}
            <button class="icon-btn" title="Продолжить" onclick={() => musicControl('resume')}>
              <Icon name="play" size={16} />
            </button>
          {/if}
          {#if canSkipCurrent()}
            <button class="icon-btn" title="Пропустить трек" onclick={() => musicControl('skip')}>
              <Icon name="next" size={16} />
            </button>
          {/if}
          {#if isAdmin}
            <button class="icon-btn danger" title="Остановить и очистить очередь" onclick={() => musicControl('stop')}>
              <Icon name="square" size={15} />
            </button>
          {/if}
          <button
            class="icon-btn"
            class:active={$musicMiniPlayer}
            title="Мини-плеер YouTube (если браузер блокирует автозапуск звука — нажмите ▶ в нём)"
            onclick={() => musicMiniPlayer.set(!$musicMiniPlayer)}
          >
            <Icon name="pip" size={16} />
          </button>
        </div>
        <label class="mu-vol">
          <Icon name={$settings.musicVolume === 0 ? 'volume-off' : 'volume'} size={15} />
          <input
            type="range"
            min="0"
            max="100"
            step="1"
            value={$settings.musicVolume}
            oninput={(e) => setMusicVolume(Number(e.currentTarget.value))}
          />
          <span class="dim small-text">{$settings.musicVolume}%</span>
        </label>
        <div class="dim small-text mu-diag">
          {#if !$musicListening}
            Плеер выключен — нажмите «Слушать», чтобы включить звук.
          {:else if $musicPlayerDiag?.api === 'ошибка загрузки'}
            Не удалось загрузить YouTube API — проверьте интернет.
          {:else if !$musicPlayerDiag?.ready}
            Плеер: загрузка…
          {:else}
            Плеер: {playerLabel(playerState)}
            {#if $musicPlayerDiag.volume !== null}· громкость {$musicPlayerDiag.volume}{/if}
            {#if $musicPlayerDiag.muted}· звук выключен плеером{/if}
            {#if $musicPlayerDiag.error !== null}· ошибка {$musicPlayerDiag.error}{/if}
            {#if playerBlocked}
              <br />Похоже, автозапуск со звуком заблокирован: включите мини-плеер (кнопка выше) и нажмите ▶ прямо в нём.
            {/if}
          {/if}
        </div>
      </div>
    </div>
  {:else}
    <div class="mu-empty dim">
      Ничего не играет. Добавьте видео поиском или ссылкой — оно начнётся сразу.
    </div>
    <div class="mu-listen-row">
      <span class="dim small-text">Слушаю музыку</span>
      <button
        class="btn small"
        class:primary={!$musicListening}
        onclick={() => setMusicListening(!$musicListening)}
      >
        {$musicListening ? 'Выключить' : 'Включить'}
      </button>
    </div>
  {/if}

  {#if queue.length > 0}
    <div class="mu-queue-head">
      <span class="mu-section">Далее в очереди</span>
      {#if isAdmin}
        <button class="btn small" onclick={() => musicControl('clear')}>Очистить</button>
      {/if}
    </div>
    <div class="mu-list">
      {#each queue as item (item.id)}
        <div class="mu-item">
          <img class="mu-item-thumb" src={thumb(item.video_id)} alt="" />
          <div class="mu-item-main">
            <div class="mu-item-title" title={item.title}>{item.title}</div>
            <div class="dim small-text">
              {item.requested_by_name || '—'} · {fmt(item.duration_sec)}
            </div>
          </div>
          {#if isAdmin || isAuthor(item)}
            <button
              class="icon-btn"
              title="Убрать из очереди"
              onclick={() => musicControl('remove', item.id)}
            >
              <Icon name="close" size={15} />
            </button>
          {/if}
        </div>
      {/each}
    </div>
  {/if}

  {#if results.length > 0}
    <div class="mu-section">Результаты поиска</div>
    <div class="mu-list">
      {#each results as v (v.video_id)}
        <button class="mu-result" title="Добавить в очередь" onclick={() => addVideo(v)}>
          <img class="mu-item-thumb" src={v.thumbnail} alt="" />
          <span class="mu-item-main">
            <span class="mu-item-title">{v.title}</span>
            <span class="dim small-text">
              {v.channel} · {fmt(v.duration_sec)}
            </span>
          </span>
          <span class="mu-add"><Icon name="plus" size={16} /></span>
        </button>
      {/each}
    </div>
  {/if}

  {#if current}
    <div class="dim small-text mu-note">
      Музыка играет синхронно у каждого слушателя — кнопка «Слушать» включает звук у вас.
    </div>
  {/if}
</div>

<style>
  .mu {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .mu-search {
    display: flex;
    gap: 6px;
  }
  .mu-search .input {
    flex: 1;
    min-width: 0;
  }
  .small-text {
    font-size: 12px;
  }
  .mu-error {
    font-size: 13px;
    color: var(--danger);
    background: color-mix(in srgb, var(--danger) 10%, transparent);
    border-radius: 8px;
    padding: 8px 10px;
  }
  .mu-now {
    display: flex;
    gap: 10px;
    background: color-mix(in srgb, var(--accent) 8%, transparent);
    border: 1px solid color-mix(in srgb, var(--accent) 25%, var(--border));
    border-radius: 10px;
    padding: 10px;
  }
  .mu-thumb {
    width: 104px;
    height: 78px;
    object-fit: cover;
    border-radius: 6px;
    flex: none;
    background: #000;
  }
  .mu-now-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .mu-title {
    font-weight: 600;
    font-size: 14px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mu-progress {
    height: 5px;
    border-radius: 999px;
    background: var(--bg-input);
    overflow: hidden;
  }
  .mu-progress span {
    display: block;
    height: 100%;
    background: var(--accent);
    transition: width 0.25s linear;
  }
  .mu-controls {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .mu-vol {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .mu-vol input {
    width: 110px;
    accent-color: var(--accent);
  }
  .mu-empty {
    font-size: 13px;
    padding: 8px 2px;
  }
  .mu-listen-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .mu-section {
    font-weight: 600;
    font-size: 13px;
  }
  .mu-queue-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: 4px;
  }
  .mu-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .mu-item,
  .mu-result {
    display: flex;
    align-items: center;
    gap: 9px;
    width: 100%;
    text-align: left;
    padding: 6px;
    border-radius: 8px;
    background: transparent;
    border: 0;
    color: var(--text);
  }
  .mu-result:hover {
    background: var(--bg-hover);
    cursor: pointer;
  }
  .mu-item-thumb {
    width: 64px;
    height: 48px;
    object-fit: cover;
    border-radius: 5px;
    flex: none;
    background: #000;
  }
  .mu-item-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .mu-item-title {
    font-size: 13px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .mu-add {
    color: var(--accent);
    display: inline-flex;
  }
  .mu-note {
    margin-top: auto;
  }
  .mu-diag {
    line-height: 1.45;
  }
</style>
