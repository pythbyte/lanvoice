<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { isTauri } from '@tauri-apps/api/core';
  import type { UnlistenFn } from '@tauri-apps/api/event';
  import { getCurrentWebview } from '@tauri-apps/api/webview';
  import { pickFiles, sendChat, sendDirect, sendFiles } from '../core/controller';
  import { settings } from '../core/settings';
  import {
    chat,
    dmTarget,
    menu,
    peers,
    session,
    transfers,
    unread,
    type ChatItem,
    type Transfer
  } from '../core/state';
  import Avatar from './Avatar.svelte';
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
  let input = $state<HTMLTextAreaElement>();

  const target = $derived($dmTarget ? ($peers[$dmTarget] ?? null) : null);

  $effect(() => {
    if ($dmTarget) input?.focus();
  });

  function who(id: string): { avatar: string | null; color: string } {
    if (id === $session.meId) return { avatar: $settings.avatar, color: $settings.color };
    const p = $peers[id];
    return { avatar: p?.avatar ?? null, color: p?.color ?? '' };
  }

  function openMenu(e: MouseEvent, id: string) {
    if (id === $session.meId || !$peers[id]) return;
    e.preventDefault();
    menu.set({ id, x: e.clientX, y: e.clientY });
  }

  const feed = $derived.by(() => {
    const entries: FeedEntry[] = [
      ...$chat.map((m): FeedEntry => ({ kind: 'chat', key: `c:${m.id}`, ts: m.ts, item: m })),
      ...$transfers.map(
        (t): FeedEntry => ({ kind: 'file', key: `f:${t.id}`, ts: t.ts, item: t })
      )
    ];
    return entries.sort((a, b) => a.ts - b.ts);
  });

  // Stick to the bottom only while the reader is already there; otherwise
  // count unseen messages and offer a jump button instead of yanking the
  // scroll position away from history being read.
  let stick = $state(true);
  let belowUnread = $state(0);

  function onScroll(): void {
    if (!box) return;
    stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    if (stick) belowUnread = 0;
  }

  function jumpToBottom(): void {
    stick = true;
    belowUnread = 0;
    if (box) box.scrollTop = box.scrollHeight;
  }

  let shown = -1;
  $effect(() => {
    const count = feed.length;
    if (count === shown) return;
    const added = shown < 0 ? 0 : count - shown;
    shown = count;
    void tick().then(() => {
      if (!box) return;
      if (stick) {
        box.scrollTop = box.scrollHeight;
        belowUnread = 0;
      } else if (added > 0) {
        belowUnread += added;
      }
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

  async function submit(): Promise<void> {
    if (!text.trim()) return;
    const ok = $dmTarget ? await sendDirect($dmTarget, text) : await sendChat(text);
    if (ok) text = '';
  }
</script>

<div class="chat" bind:this={root}>
  <div class="chat-head">
    <span>Чат</span>
    {#if $unread > 0}
      <span class="badge" title="Непрочитанные сообщения">{$unread > 99 ? '99+' : $unread}</span>
    {/if}
  </div>
  <div class="messages" bind:this={box} onscroll={onScroll}>
    {#each feed as entry (entry.key)}
      {#if entry.kind === 'chat'}
        {#if entry.item.system}
          <div class="system dim">{entry.item.text}</div>
        {:else}
          {@const w = who(entry.item.from)}
          <div class="msg" class:direct={entry.item.direct}>
            <Avatar name={entry.item.name} src={w.avatar} color={w.color} size={30} />
            <div class="body">
              <div class="meta">
                <b
                  class="author"
                  role="presentation"
                  oncontextmenu={(e) => openMenu(e, entry.item.from)}>{entry.item.name}</b
                >
                {#if entry.item.direct}
                  <span class="tag">
                    {entry.item.from === $session.meId
                      ? `ЛС → ${entry.item.toName}`
                      : 'ЛС → вам'}
                  </span>
                {/if}
                <span class="dim">{formatTime(entry.item.ts)}</span>
              </div>
              <div class="text">{entry.item.text}</div>
            </div>
          </div>
        {/if}
      {:else}
        <FileCard transfer={entry.item} />
      {/if}
    {/each}
  </div>

  {#if !stick && belowUnread > 0}
    <button class="jump btn small" onclick={jumpToBottom}>Новые сообщения ({belowUnread}) ↓</button>
  {/if}

  {#if target}
    <div class="dm-chip">
      <Icon name="message" size={14} />
      <span>Личное сообщение: <b>{target.name}</b></span>
      <button class="x" title="Отменить" onclick={() => dmTarget.set(null)}>
        <Icon name="close" size={13} />
      </button>
    </div>
  {/if}

  <div class="composer" class:dm={!!target}>
    <button class="icon-btn attach" title="Отправить файлы в канал" onclick={pickFiles}>
      <Icon name="clip" />
    </button>
    <textarea
      class="input"
      rows="1"
      placeholder={target ? `Сообщение для ${target.name}` : 'Сообщение в канал'}
      bind:this={input}
      bind:value={text}
      onkeydown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          void submit();
        }
      }}
    ></textarea>
    <button class="icon-btn" title="Отправить" disabled={!text.trim()} onclick={() => void submit()}><Icon name="send" /></button>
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
  .chat-head {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    height: 34px;
    padding: 0 12px;
    border-bottom: 1px solid var(--border);
    font-size: 13px;
    font-weight: 600;
  }
  .badge {
    min-width: 20px;
    height: 20px;
    padding: 0 6px;
    display: inline-grid;
    place-items: center;
    border-radius: 10px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: 11px;
    font-weight: 700;
    line-height: 1;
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
  .msg {
    display: flex;
    gap: 10px;
    align-items: flex-start;
  }
  .msg.direct {
    padding: 6px 8px;
    border-left: 3px solid var(--accent);
    background: color-mix(in srgb, var(--accent) 8%, transparent);
    border-radius: 0 8px 8px 0;
  }
  .body {
    min-width: 0;
    flex: 1;
  }
  .meta {
    font-size: 12px;
    display: flex;
    align-items: baseline;
    gap: 8px;
  }
  .tag {
    color: var(--accent);
    font-weight: 600;
  }
  .dm-chip {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    border-top: 1px solid var(--border);
    background: color-mix(in srgb, var(--accent) 10%, transparent);
    color: var(--accent);
    font-size: 12px;
  }
  .dm-chip span {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .dm-chip .x {
    display: grid;
    place-items: center;
    width: 22px;
    height: 22px;
    padding: 0;
    border: 0;
    background: transparent;
    border-radius: 6px;
    cursor: pointer;
    color: inherit;
  }
  .dm-chip .x:hover {
    background: var(--bg-hover);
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
  .composer.dm {
    border-top: 0;
  }
  .composer .icon-btn {
    flex: none;
  }
  .composer textarea.input {
    resize: none;
    field-sizing: content;
    max-height: 120px;
  }
  .composer .icon-btn:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .jump {
    position: absolute;
    right: 16px;
    bottom: 88px;
    z-index: 3;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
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
