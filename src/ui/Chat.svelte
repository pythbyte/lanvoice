<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { isTauri } from '@tauri-apps/api/core';
  import type { UnlistenFn } from '@tauri-apps/api/event';
  import { getCurrentWebview } from '@tauri-apps/api/webview';
  import { pickFiles, sendChat, sendFiles } from '../core/controller';
  import { chat, transfers, type ChatItem, type Transfer } from '../core/state';
  import FileCard from './FileCard.svelte';
  import Icon from './Icon.svelte';
  import { formatTime } from './format';

  type FeedEntry =
    | { kind: 'chat'; key: string; ts: number; item: ChatItem }
    | { kind: 'file'; key: string; ts: number; item: Transfer };

  let text = $state('');
  let box = $state<HTMLDivElement>();
  let root = $state<HTMLDivElement>();
  let dragging = $state(false);

  const feed = $derived.by(() => {
    const entries: FeedEntry[] = [
      ...$chat.map((m): FeedEntry => ({ kind: 'chat', key: `c:${m.id}`, ts: m.ts, item: m })),
      ...$transfers.map(
        (t): FeedEntry => ({ kind: 'file', key: `f:${t.id}`, ts: t.ts, item: t })
      )
    ];
    return entries.sort((a, b) => a.ts - b.ts);
  });

  let shown = -1;
  $effect(() => {
    const count = feed.length;
    if (count === shown) return;
    shown = count;
    void tick().then(() => {
      if (box) box.scrollTop = box.scrollHeight;
    });
  });

  onMount(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: UnlistenFn | undefined;

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === 'leave') {
          dragging = false;
          return;
        }

        const scale = window.devicePixelRatio || 1;
        const x = payload.position.x / scale;
        const y = payload.position.y / scale;
        const rect = root?.getBoundingClientRect();
        const overPanel =
          !!rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;

        if (payload.type === 'enter' || payload.type === 'over') {
          dragging = overPanel;
          return;
        }

        dragging = false;
        if (overPanel && payload.paths.length > 0) void sendFiles(payload.paths);
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  });

  function submit() {
    sendChat(text);
    text = '';
  }
</script>

<div class="chat" bind:this={root}>
  <div class="messages" bind:this={box}>
    {#each feed as entry (entry.key)}
      {#if entry.kind === 'chat'}
        {#if entry.item.system}
          <div class="system dim">{entry.item.text}</div>
        {:else}
          <div class="msg">
            <div class="meta">
              <b>{entry.item.name}</b>
              <span class="dim">{formatTime(entry.item.ts)}</span>
            </div>
            <div class="text">{entry.item.text}</div>
          </div>
        {/if}
      {:else}
        <FileCard transfer={entry.item} />
      {/if}
    {/each}
  </div>

  <div class="composer">
    <button class="icon-btn attach" title="Отправить файлы" onclick={pickFiles}>
      <Icon name="clip" />
    </button>
    <input
      class="input"
      placeholder="Сообщение в канал"
      bind:value={text}
      onkeydown={(e) => e.key === 'Enter' && submit()}
    />
    <button class="icon-btn" title="Отправить" onclick={submit}><Icon name="send" /></button>
  </div>

  {#if dragging}
    <div class="dropzone">
      <Icon name="clip" size={30} />
      <div>Отпустите, чтобы отправить файлы</div>
    </div>
  {/if}
</div>

<style>
  .chat {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .messages {
    flex: 1;
    overflow-y: auto;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .system {
    font-size: 12px;
    text-align: center;
  }
  .meta {
    font-size: 12px;
  }
  .text {
    white-space: pre-wrap;
    word-break: break-word;
    user-select: text;
  }
  .composer {
    display: flex;
    gap: 8px;
    padding: 12px;
    border-top: 1px solid var(--border);
  }
  .composer .icon-btn {
    flex: none;
  }
  .attach {
    color: var(--accent);
  }
  .dropzone {
    position: absolute;
    inset: 8px;
    z-index: 10;
    pointer-events: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 20px;
    text-align: center;
    border: 2px dashed var(--accent);
    border-radius: calc(var(--radius) + 2px);
    background: color-mix(in srgb, var(--bg-elev) 88%, transparent);
    color: var(--accent);
    font-weight: 600;
  }
</style>
