<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import { isTauri } from '@tauri-apps/api/core';
  import type { UnlistenFn } from '@tauri-apps/api/event';
  import { getCurrentWebview } from '@tauri-apps/api/webview';
  import {
    editChatMessage,
    editDirectMessage,
    mentionUser,
    openExternalLink,
    pickFiles,
    sendChat,
    sendDirect,
    sendFiles,
    sendPastedImage,
    watch,
    watchCam
  } from '../core/controller';
  import { settings } from '../core/settings';
  import {
    chat,
    dmTarget,
    mentionInsert,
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
  import { formatDay, formatTime } from './format';

  type FeedEntry =
    | { kind: 'chat'; key: string; ts: number; item: ChatItem }
    | { kind: 'file'; key: string; ts: number; item: Transfer };

  let text = $state('');
  let box = $state<HTMLDivElement>();
  let root = $state<HTMLDivElement>();
  let dragging = $state(false);
  let input = $state<HTMLTextAreaElement>();
  let replyTo = $state<ChatItem | null>(null);
  let editingId = $state<string | null>(null);
  let editText = $state('');
  let editInput = $state<HTMLTextAreaElement>();
  let showSearch = $state(false);
  let query = $state('');
  let searchInput = $state<HTMLInputElement>();

  const target = $derived($dmTarget ? ($peers[$dmTarget] ?? null) : null);

  $effect(() => {
    if ($dmTarget) input?.focus();
  });

  // Left-clicking a user (here or in the channel tree) asks for an
  // @mention to be inserted at the composer's cursor.
  let lastMentionNonce = 0;
  $effect(() => {
    const m = $mentionInsert;
    if (!m || m.nonce === lastMentionNonce) return;
    lastMentionNonce = m.nonce;
    untrack(() => insertMention(m.name));
  });

  function insertMention(name: string) {
    const token = `@${name}`;
    const el = input;
    const start = el?.selectionStart ?? text.length;
    const end = el?.selectionEnd ?? start;
    const before = text.slice(0, start);
    const after = text.slice(end);
    const lead = before && !/\s$/.test(before) ? ' ' : '';
    const trail = after && !/^\s/.test(after) ? ' ' : '';
    const insert = `${lead}${token}${trail}`;
    text = before + insert + after;
    const pos = start + insert.length;
    void tick().then(() => {
      input?.focus();
      input?.setSelectionRange(pos, pos);
    });
  }

  $effect(() => {
    if (showSearch) searchInput?.focus();
  });

  $effect(() => {
    if (editingId && editInput) {
      editInput.focus();
      editInput.setSelectionRange(editInput.value.length, editInput.value.length);
    }
  });

  // Grow the composer with its content (up to the CSS max-height).
  $effect(() => {
    void text;
    if (input) {
      input.style.height = 'auto';
      input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
    }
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

  const queryLower = $derived(query.trim().toLowerCase());

  const visibleFeed = $derived.by(() => {
    if (!queryLower) return feed;
    return feed.filter((e) =>
      e.kind === 'chat'
        ? `${e.item.name} ${e.item.text} ${e.item.reply?.text ?? ''}`
            .toLowerCase()
            .includes(queryLower)
        : `${e.item.name} ${e.item.fromName}`.toLowerCase().includes(queryLower)
    );
  });

  const rows = $derived.by(() =>
    visibleFeed.map((entry, i) => ({
      ...entry,
      dayLabel:
        i === 0 || new Date(visibleFeed[i - 1].ts).toDateString() !== new Date(entry.ts).toDateString()
          ? formatDay(entry.ts)
          : null
    }))
  );

  // Broadcasts in this channel nobody is watching yet (screen shares and
  // cameras alike): offered here in chat, the stage only appears after
  // clicking through.
  const streamOffers = $derived.by(() => {
    const offers: { id: string; kind: 'screen' | 'cam'; label: string }[] = [];
    for (const p of Object.values($peers)) {
      if (p.channel !== $session.channel) continue;
      if (p.state.screen && !p.watching) {
        offers.push({
          id: p.id,
          kind: 'screen',
          label: `${p.name} показывает экран${p.state.screen_height ? ` · ${p.state.screen_height}p` : ''} — смотреть`
        });
      }
      if (p.state.camera && !p.camWatching) {
        offers.push({ id: p.id, kind: 'cam', label: `${p.name} включил камеру — смотреть` });
      }
    }
    return offers;
  });

  const userResults = $derived.by(() => {
    if (!queryLower) return [];
    return Object.values($peers)
      .filter((p) => p.id !== $session.meId && p.name.toLowerCase().includes(queryLower))
      .slice(0, 8);
  });

  function pickUser(id: string) {
    dmTarget.set(id);
    query = '';
    showSearch = false;
    input?.focus();
  }

  // Split text into plain / highlighted / link segments for rendering:
  // search hits become <mark>, URLs become links (trailing punctuation
  // like "." or ")" stays outside the href).
  type Seg = { t: string; href?: string; mark?: boolean };
  function textParts(value: string): Seg[] {
    const chunks: Seg[] = [];
    if (queryLower) {
      let rest = value;
      for (;;) {
        const at = rest.toLowerCase().indexOf(queryLower);
        if (at < 0) break;
        if (at > 0) chunks.push({ t: rest.slice(0, at) });
        chunks.push({ t: rest.slice(at, at + queryLower.length), mark: true });
        rest = rest.slice(at + queryLower.length);
        if (!rest) break;
      }
      if (rest) chunks.push({ t: rest });
    } else {
      chunks.push({ t: value });
    }
    const out: Seg[] = [];
    for (const chunk of chunks) {
      if (chunk.mark) {
        out.push(chunk);
        continue;
      }
      let idx = 0;
      for (const m of chunk.t.matchAll(/https?:\/\/[^\s]+/g)) {
        let url = m[0];
        let trailing = '';
        while (url && /[.,;:!?)\]}>"']/.test(url.slice(-1))) {
          trailing = url.slice(-1) + trailing;
          url = url.slice(0, -1);
        }
        if (m.index > idx) out.push({ t: chunk.t.slice(idx, m.index) });
        if (url) out.push({ t: url, href: url });
        if (trailing) out.push({ t: trailing });
        idx = (m.index ?? 0) + m[0].length;
      }
      if (idx < chunk.t.length) out.push({ t: chunk.t.slice(idx) });
    }
    return out;
  }

  function startReply(item: ChatItem) {
    replyTo = item;
    input?.focus();
  }

  function jumpToMessage(id: string) {
    document
      .getElementById(`msg-${id}`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function startEdit(item: ChatItem) {
    editingId = item.id;
    editText = item.text;
  }

  async function saveEdit(item: ChatItem) {
    const clean = editText.trim();
    editingId = null;
    if (!clean || clean === item.text) return;
    if (item.direct) await editDirectMessage(item.id, item.to, clean);
    else await editChatMessage(item.id, clean);
  }

  async function onPaste(e: ClipboardEvent) {
    const files = Array.from(e.clipboardData?.files ?? []).filter((f) =>
      f.type.startsWith('image/')
    );
    if (!files.length) return;
    e.preventDefault();
    for (const file of files) {
      await sendPastedImage(file, $dmTarget);
    }
  }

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
    const reply = replyTo
      ? { id: replyTo.id, from: replyTo.from, name: replyTo.name, text: replyTo.text }
      : null;
    const ok = $dmTarget
      ? await sendDirect($dmTarget, text, reply)
      : await sendChat(text, reply);
    if (ok) {
      text = '';
      replyTo = null;
    }
  }
</script>

<div class="chat" bind:this={root}>
  <div class="chat-head">
    <span>Чат</span>
    {#if $unread > 0}
      <span class="badge" title="Непрочитанные сообщения">{$unread > 99 ? '99+' : $unread}</span>
    {/if}
    <button
      class="icon-btn small head-btn"
      class:active={showSearch}
      title="Поиск по чату и пользователям"
      onclick={() => (showSearch = !showSearch)}
    >
      <Icon name="search" size={15} />
    </button>
  </div>

  {#if showSearch}
    <div class="search-row">
      <input
        class="input"
        bind:this={searchInput}
        bind:value={query}
        placeholder="Поиск по сообщениям и пользователям"
        onkeydown={(e) => {
          if (e.key === 'Escape') {
            query = '';
            showSearch = false;
          }
        }}
      />
      {#if query}
        <button class="icon-btn small" title="Очистить" onclick={() => (query = '')}>
          <Icon name="close" size={14} />
        </button>
      {/if}
    </div>
    {#if userResults.length > 0}
      <div class="search-users">
        {#each userResults as u (u.id)}
          <button class="user-hit" onclick={() => pickUser(u.id)}>
            <Avatar name={u.name} src={u.avatar} color={u.color} size={27} />
            <span class="user-name">{u.name}</span>
            <span class="dim small-text">личное сообщение</span>
          </button>
        {/each}
      </div>
    {/if}
  {/if}

  {#if streamOffers.length > 0}
    <div class="stream-offers">
      {#each streamOffers as offer (offer.id + ':' + offer.kind)}
        <button
          class="btn small stream-offer"
          onclick={() =>
            offer.kind === 'cam' ? watchCam(offer.id, true) : watch(offer.id, true)}
        >
          <Icon name={offer.kind === 'cam' ? 'camera' : 'eye'} size={14} />{offer.label}
        </button>
      {/each}
    </div>
  {/if}

  {#snippet richText(value: string)}
    {#each textParts(value) as part, i (i)}
      {#if part.href}
        <a
          href={part.href}
          target="_blank"
          rel="noreferrer"
          onclick={(e) => {
            e.preventDefault();
            void openExternalLink(part.href ?? '');
          }}>{part.t}</a
        >
      {:else if part.mark}
        <mark>{part.t}</mark>
      {:else}
        {part.t}
      {/if}
    {/each}
  {/snippet}

  <div class="messages" bind:this={box} onscroll={onScroll}>
    {#each rows as entry (entry.key)}
      {#if entry.dayLabel}
        <div class="day-sep"><span>{entry.dayLabel}</span></div>
      {/if}
      {#if entry.kind === 'chat'}
        {#if entry.item.system}
          <div class="system dim">{@render richText(entry.item.text)}</div>
        {:else}
          {@const w = who(entry.item.from)}
          <div class="msg" id={`msg-${entry.item.id}`} class:direct={entry.item.direct}>
            <span
              class="avatar-hit"
              role="presentation"
              title={entry.item.from === $session.meId ? '' : 'Упомянуть в чате'}
              onclick={() =>
                entry.item.from !== $session.meId && mentionUser(entry.item.name)}
              oncontextmenu={(e) => openMenu(e, entry.item.from)}
            >
              <Avatar name={entry.item.name} src={w.avatar} color={w.color} size={34} />
            </span>
            <div class="body">
              <div class="meta">
                <b
                  class="author"
                  role="presentation"
                  title={entry.item.from === $session.meId ? '' : 'Упомянуть в чате'}
                  onclick={() =>
                    entry.item.from !== $session.meId && mentionUser(entry.item.name)}
                  oncontextmenu={(e) => openMenu(e, entry.item.from)}>{@render richText(entry.item.name)}</b
                >
                {#if entry.item.direct}
                  <span class="tag">
                    {entry.item.from === $session.meId
                      ? `ЛС → ${entry.item.toName}`
                      : 'ЛС → вам'}
                  </span>
                {/if}
                <span class="dim">{formatTime(entry.item.ts)}</span>
                {#if entry.item.edited}<span class="dim edited">(ред.)</span>{/if}
              </div>
              {#if entry.item.reply}
                <button
                  class="quote"
                  title="Перейти к цитируемому сообщению"
                  onclick={() => jumpToMessage(entry.item.reply!.id)}
                >
                  <b>{entry.item.reply.name}</b>
                  <span>{entry.item.reply.text}</span>
                </button>
              {/if}
              {#if editingId === entry.item.id}
                <textarea
                  class="input edit-box"
                  bind:this={editInput}
                  bind:value={editText}
                  rows="2"
                  onkeydown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void saveEdit(entry.item);
                    }
                    if (e.key === 'Escape') editingId = null;
                  }}
                ></textarea>
                <div class="edit-actions">
                  <button class="btn small primary" onclick={() => void saveEdit(entry.item)}>
                    Сохранить
                  </button>
                  <button class="btn small" onclick={() => (editingId = null)}>Отмена</button>
                </div>
              {:else}
                <div class="text">{@render richText(entry.item.text)}</div>
              {/if}
            </div>
            <span class="msg-actions">
              {#if entry.item.from === $session.meId}
                <button class="msg-act" title="Редактировать" onclick={() => startEdit(entry.item)}>
                  <Icon name="pencil" size={12} />
                </button>
              {/if}
              <button class="msg-act" title="Ответить" onclick={() => startReply(entry.item)}>
                <Icon name="reply" size={12} />
              </button>
            </span>
          </div>
        {/if}
      {:else}
        <FileCard transfer={entry.item} />
      {/if}
    {/each}
    {#if queryLower && visibleFeed.length === 0}
      <div class="dim system">Ничего не найдено</div>
    {/if}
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

  {#if replyTo}
    <div class="reply-chip">
      <Icon name="reply" size={14} />
      <span class="reply-chip-text"><b>{replyTo.name}:</b> {replyTo.text}</span>
      <button class="x" title="Отменить ответ" onclick={() => (replyTo = null)}>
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
      onpaste={onPaste}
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
    font-size: 14px;
    font-weight: 600;
  }
  .head-btn {
    margin-left: auto;
  }
  .head-btn.active {
    background: var(--bg-hover);
    color: var(--accent);
  }
  .stream-offers {
    flex: none;
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--border);
    background: color-mix(in srgb, var(--accent) 10%, transparent);
  }
  .stream-offer {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .search-row {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--border);
  }
  .search-row .input {
    flex: 1;
    min-width: 0;
  }
  .search-users {
    flex: none;
    display: flex;
    flex-direction: column;
    border-bottom: 1px solid var(--border);
    max-height: 180px;
    overflow-y: auto;
  }
  .user-hit {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 7px 12px;
    font-size: 15px;
    border: 0;
    background: transparent;
    cursor: pointer;
    color: var(--text);
    text-align: left;
  }
  .user-hit:hover {
    background: var(--bg-hover);
  }
  .user-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .small-text {
    font-size: 13px;
  }
  .day-sep {
    display: flex;
    align-items: center;
    gap: 10px;
    color: var(--text-dim);
    font-size: 12px;
  }
  .day-sep::before,
  .day-sep::after {
    content: '';
    flex: 1;
    height: 1px;
    background: var(--border);
  }
  .day-sep span {
    padding: 2px 8px;
    border-radius: 8px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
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
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .system {
    font-size: 13px;
    text-align: center;
  }
  .msg {
    position: relative;
    display: flex;
    gap: 12px;
    align-items: flex-start;
  }
  .msg-actions {
    position: absolute;
    right: 4px;
    top: -4px;
    display: flex;
    gap: 2px;
    opacity: 0;
    transition: opacity 0.12s;
  }
  .msg:hover .msg-actions {
    opacity: 1;
  }
  .msg-act {
    width: 22px;
    height: 22px;
    display: grid;
    place-items: center;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
  }
  .msg-act:hover {
    color: var(--accent);
  }
  .avatar-hit {
    display: inline-flex;
    flex: none;
    cursor: pointer;
  }
  .author {
    cursor: pointer;
  }
  .quote {
    display: flex;
    flex-direction: column;
    gap: 1px;
    width: 100%;
    margin: 4px 0 2px;
    padding: 6px 9px;
    border: 0;
    border-left: 3px solid var(--accent);
    border-radius: 0 6px 6px 0;
    background: var(--bg-input);
    color: var(--text-dim);
    font-size: 13px;
    text-align: left;
    cursor: pointer;
  }
  .quote b {
    color: var(--accent);
  }
  .quote span {
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    word-break: break-word;
  }
  .edit-box {
    width: 100%;
    margin-top: 4px;
    resize: none;
    font-size: 15px;
    line-height: 1.45;
  }
  .edit-actions {
    display: flex;
    gap: 6px;
    margin-top: 6px;
  }
  .edited {
    font-size: 12px;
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
    font-size: 13px;
    display: flex;
    align-items: baseline;
    gap: 9px;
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
    font-size: 13px;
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
    font-size: 15px;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-word;
    user-select: text;
  }
  .text :global(a) {
    color: var(--accent);
  }
  .text :global(mark),
  .meta :global(mark) {
    background: color-mix(in srgb, var(--accent) 45%, transparent);
    color: inherit;
    border-radius: 3px;
    padding: 0 1px;
  }
  .reply-chip {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    border-top: 1px solid var(--border);
    border-left: 3px solid var(--accent);
    background: var(--bg-input);
    color: var(--text-dim);
    font-size: 12px;
  }
  .reply-chip-text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .reply-chip .x {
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
    flex: none;
  }
  .reply-chip .x:hover {
    background: var(--bg-hover);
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
    min-width: 0;
    max-height: 120px;
    overflow-y: auto;
    font-size: 15px;
    line-height: 1.45;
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
