<script lang="ts">
  import {
    enqueueMusic,
    musicControl,
    setMusicListening,
    setMusicVolume
  } from '../core/controller';
  import { ipc, type YtVideo } from '../core/ipc';
  import type { MusicItem } from '../core/bindings';
  import { settings } from '../core/settings';
  import { musicError, musicListening, musicPlayerDiag, musicState, session } from '../core/state';
  import Icon from './Icon.svelte';
  import { tr } from '../core/i18n';

  let query = $state('');
  let results = $state<YtVideo[]>([]);
  let busy = $state(false);
  let error = $state<string | null>(null);

  const current = $derived($musicState?.current ?? null);
  const queue = $derived($musicState?.queue ?? []);
  const playing = $derived($musicState?.status === 'playing');
  const paused = $derived($musicState?.status === 'paused');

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
        return $tr('играет');
      case 2:
        return $tr('пауза');
      case 3:
        return $tr('буферизация');
      case 5:
        return $tr('готов (cued)');
      case 0:
        return $tr('конец');
      case -1:
        return $tr('не начат');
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
  <div class="mu-experimental" role="note">
    <span class="mu-exp-badge">{$tr('Экспериментально')}</span>
    <span>
      {$tr('Эта функция находится в разработке и может работать некорректно: поиск, синхронизация между слушателями и воспроизведение могут давать сбои.')}
    </span>
  </div>
  <div class="mu-search">
    <input
      class="input"
      type="text"
      placeholder={$tr('Поиск или ссылка на YouTube…')}
      bind:value={query}
      disabled={busy}
      onkeydown={(e) => e.key === 'Enter' && void submitSearch()}
    />
    <button class="btn small" disabled={busy || !query.trim()} onclick={() => void submitSearch()}>
      {busy ? '…' : $tr('Найти')}
    </button>
  </div>
  <div class="dim small-text">
    {$tr('Ссылку можно просто вставить сюда и нажать Enter — видео добавится в очередь.')}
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
          {$tr('Заказал: {name}', { name: current.requested_by_name || '—' })}
          {#if paused}{$tr('· пауза')}{/if}
        </div>
        <div class="mu-controls">
          <button
            class="btn small primary"
            onclick={() => setMusicListening(!$musicListening)}
          >
            <Icon name={$musicListening ? 'pause' : 'play'} size={14} />
            {$musicListening ? $tr('Не слушать') : $tr('Слушать')}
          </button>
          {#if isAdmin && playing}
            <button class="icon-btn" title={$tr('Пауза')} onclick={() => musicControl('pause')}>
              <Icon name="pause" size={16} />
            </button>
          {/if}
          {#if isAdmin && paused}
            <button class="icon-btn" title={$tr('Продолжить')} onclick={() => musicControl('resume')}>
              <Icon name="play" size={16} />
            </button>
          {/if}
          {#if canSkipCurrent()}
            <button class="icon-btn" title={$tr('Пропустить трек')} onclick={() => musicControl('skip')}>
              <Icon name="next" size={16} />
            </button>
          {/if}
          {#if isAdmin}
            <button class="icon-btn danger" title={$tr('Остановить и очистить очередь')} onclick={() => musicControl('stop')}>
              <Icon name="square" size={15} />
            </button>
          {/if}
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
            {$tr('Плеер выключен — нажмите «Слушать», чтобы включить звук.')}
          {:else if $musicPlayerDiag?.api === 'ошибка загрузки'}
            {$tr('Не удалось загрузить YouTube API — проверьте интернет.')}
          {:else if !$musicPlayerDiag?.ready}
            {$tr('Плеер: загрузка…')}
          {:else}
            {$tr('Плеер: {state}', { state: playerLabel(playerState) })}
            {#if $musicPlayerDiag.volume !== null}{$tr('· громкость {volume}', { volume: $musicPlayerDiag.volume })}{/if}
            {#if $musicPlayerDiag.muted}{$tr('· звук выключен плеером')}{/if}
            {#if $musicPlayerDiag.error !== null}{$tr('· ошибка {error}', { error: $musicPlayerDiag.error })}{/if}
            {#if playerBlocked}
              <br />{$tr('Похоже, автозапуск со звуком заблокирован: кликните в любом месте окна приложения.')}
            {/if}
          {/if}
        </div>
      </div>
    </div>
  {:else}
    <div class="mu-empty dim">
      {$tr('Ничего не играет. Добавьте видео поиском или ссылкой — оно начнётся сразу.')}
    </div>
    <div class="mu-listen-row">
      <span class="dim small-text">{$tr('Слушаю музыку')}</span>
      <button
        class="btn small"
        class:primary={!$musicListening}
        onclick={() => setMusicListening(!$musicListening)}
      >
        {$musicListening ? $tr('Выключить') : $tr('Включить')}
      </button>
    </div>
  {/if}

  {#if queue.length > 0}
    <div class="mu-queue-head">
      <span class="mu-section">{$tr('Далее в очереди')}</span>
      {#if isAdmin}
        <button class="btn small" onclick={() => musicControl('clear')}>{$tr('Очистить')}</button>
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
              title={$tr('Убрать из очереди')}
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
    <div class="mu-section">{$tr('Результаты поиска')}</div>
    <div class="mu-list">
      {#each results as v (v.video_id)}
        <button class="mu-result" title={$tr('Добавить в очередь')} onclick={() => addVideo(v)}>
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
      {$tr('Музыка играет синхронно у каждого слушателя — кнопка «Слушать» включает звук у вас.')}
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
  .mu-experimental {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    font-size: 12px;
    line-height: 1.45;
    color: var(--text-dim);
    background: color-mix(in srgb, var(--accent) 8%, transparent);
    border: 1px dashed color-mix(in srgb, var(--accent) 45%, var(--border));
    border-radius: 8px;
    padding: 8px 10px;
  }
  .mu-exp-badge {
    flex: none;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--accent-text);
    background: var(--accent);
    border-radius: 999px;
    padding: 2px 8px;
    margin-top: 1px;
    white-space: nowrap;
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
