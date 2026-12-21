<script lang="ts">
  import { cubicOut } from 'svelte/easing';
  import { fade, slide } from 'svelte/transition';
  import { cancelDialog, closeDialog, ms } from './motion';
  import { onMount, tick, untrack } from 'svelte';
  import { isTauri } from '@tauri-apps/api/core';
  import type { UnlistenFn } from '@tauri-apps/api/event';
  import { getCurrentWebview } from '@tauri-apps/api/webview';
  import {
    openDmWith,
    openExternalLink,
    pickFilesFor,
    sendChat,
    sendDirect,
    sendFiles,
    sendPastedImage,
    sendReaction,
    sendStickerMessage,
    sendTyping
  } from '../core/controller';
  import type { StickerInfo } from '../core/bindings';
  import { experimentalFeaturesEnabled, settings } from '../core/settings';
  import { debugKeyPresent } from '../core/debug';
  import { inviteLink } from '../core/signaling';
  import { historyKeyFor, MISSING_STICKER_TEXT } from '../core/history';
  import { draftKey, messageLength, MESSAGE_LIMIT } from '../core/roomUi';
  import LiveOffers from './LiveOffers.svelte';
  import {
    authorAvatars,
    channels,
    chat,
    chatView,
    dmTarget,
    menu,
    historyLoading,
    peers,
    session,
    transfers,
    typingPeers,
    type ChatItem,
    type Transfer
  } from '../core/state';
  import Avatar from './Avatar.svelte';
  import FileCard from './FileCard.svelte';
  import ImageMessage from './ImageMessage.svelte';
  import Icon from './Icon.svelte';
  import DialogCloseButton from './DialogCloseButton.svelte';
  import InviteDialog from './InviteDialog.svelte';
  import MusicPanel from './MusicPanel.svelte';
  import StickerEditor from './StickerEditor.svelte';
  import StickerMessage from './StickerMessage.svelte';
  import StickerPicker from './StickerPicker.svelte';
  import { formatDay, formatTime } from './format';
  import { localeTag, tr } from '../core/i18n';

  type FeedEntry =
    | { kind: 'chat'; key: string; ts: number; item: ChatItem }
    | { kind: 'file'; key: string; ts: number; item: Transfer };

  let { dmUnread = $bindable(), channelUnread = $bindable(), showChats = $bindable(), cinema, compact, onmenu }: {
    dmUnread: Record<string, number>;
    channelUnread: Record<string, number>;
    showChats: boolean;
    cinema: boolean;
    compact: boolean;
    onmenu: () => void;
  } = $props();
  let conversations: HTMLDialogElement;
  let sending = $state(false);
  let box = $state<HTMLDivElement>();
  let root = $state<HTMLDivElement>();
  let dragging = $state(false);
  let input = $state<HTMLTextAreaElement>();
  let showSearch = $state(false);
  let query = $state('');
  let searchInput = $state<HTMLInputElement>();
  let pickerOpen = $state(false);
  let showInvite = $state(false);
  let inviteCopied = $state(false);
  let inviteCopiedTimer: number | undefined;
  let stripEl = $state<HTMLDivElement>();
  let inviteTileEl = $state<HTMLButtonElement>();
  let inviteToastEl = $state<HTMLDivElement>();
  let inviteToastLeft = $state(57);
  let editorOpen = $state(false);
  let pickerEl = $state<HTMLDivElement>();
  let stickerToggleEl = $state<HTMLButtonElement>();
  // Hover-toolbar feedback + reaction picker anchor (message id).
  let copiedId = $state<string | null>(null);
  let copiedTimer: number | undefined;
  let reactFor = $state<string | null>(null);
  // Fixed server-allow-listed reactions (mirror REACTION_EMOJIS in
  // crates/server) — the picker never offers anything else.
  const REACTIONS = ['\u2764\uFE0F', '\u{1F525}', '\u{1F44D}', '\u{1F602}', '\u{1F62E}', '\u{1F44E}'];
  // First unseen message (divider) while scrolled away from the bottom.
  let newFromKey = $state<string | null>(null);
  const target = $derived($dmTarget ? ($peers[$dmTarget] ?? null) : null);
  const view = $derived($chatView);
  // YouTube music lives behind Settings → «Экспериментальные функции»
  // (inside developer mode); without it the tab, panel and player
  // do not exist in the UI at all.
  const musicEnabled = $derived($debugKeyPresent && experimentalFeaturesEnabled($settings));
  const currentChannelName = $derived(
    $tr($channels.find((c) => c.id === $session.channel)?.name ?? 'Канал')
  );
  const composerTarget = $derived(view === 'dm' ? target?.id ?? null : null);
  const onlinePeers = $derived.by(() =>
    Object.values($peers)
      .filter((p) => p.id !== $session.meId)
      .sort(
        (a, b) =>
          Number(a.channel !== $session.channel) - Number(b.channel !== $session.channel) ||
          a.name.localeCompare(b.name, localeTag())
      )
  );

  function channelNameOf(id: string): string {
    return $tr($channels.find((c) => c.id === id)?.name ?? id);
  }

  function closeSearch() {
    showSearch = false;
    query = '';
  }

  function backToChannel() {
    closeSearch();
    chatView.set('channel');
  }

  $effect(() => {
    if (showChats && !cinema) {
      if (!conversations.open) conversations.showModal();
    } else if (conversations.open) {
      void closeDialog(conversations);
    }
  });

  $effect(() => {
    void $dmTarget;
    void $session.channel;
    void view;
    closeSearch();
    pickerOpen = false;
    reactFor = null;
  });

  /** What a non-host participant copies from the invite plus tile: the
   * full invite link when they joined by room code, otherwise the
   * direct address they joined by (mirrors the server-block value in
   * ChannelTree). The host never copies — their plus tile opens the
   * InviteDialog instead, since only the hosting process can mint a
   * code. */
  const participantJoinValue = $derived(
    $session.inviteCode
      ? inviteLink($session.inviteCode)
      : $session.addr && $session.addr !== 'p2p'
        ? $session.addr
        : ''
  );
  const inviteCopiedText = $derived(
    $session.inviteCode ? $tr('Ссылка на вход скопирована') : $tr('Адрес входа скопирован')
  );
  const inviteTileTitle = $derived(
    $session.hosting
      ? $tr('Пригласить друга')
      : inviteCopied
        ? inviteCopiedText
        : $session.inviteCode
          ? $tr('Скопировать ссылку на вход')
          : $tr('Скопировать адрес входа')
  );
  const inviteSolo = $derived(onlinePeers.length === 0);
  const inviteLabel = $derived(
    !$session.hosting && inviteCopied ? $tr('Скопировано') : $tr('Пригласить друга')
  );
  async function onInviteTile(): Promise<void> {
    if ($session.hosting) {
      showInvite = true;
      return;
    }
    if (!participantJoinValue) return;
    try {
      await navigator.clipboard.writeText(participantJoinValue);
      // Land the toast under the invite tile (pinned at the strip's
      // right end): its offsetLeft is already in strip coordinates,
      // then clamp so the toast never spills past the strip's edge.
      inviteToastLeft = inviteTileEl?.offsetLeft ?? 57;
      inviteCopied = true;
      await tick();
      if (inviteToastEl && stripEl) {
        const maxLeft = Math.max(8, stripEl.clientWidth - inviteToastEl.offsetWidth - 8);
        inviteToastLeft = Math.min(inviteToastLeft, maxLeft);
      }
      // Restart the hide timer on repeat clicks so the toast and the
      // check icon don't vanish mid-second-click.
      if (inviteCopiedTimer !== undefined) window.clearTimeout(inviteCopiedTimer);
      inviteCopiedTimer = window.setTimeout(() => (inviteCopied = false), 2000);
    } catch {
      // Clipboard unavailable: the same value stays visible (and
      // copyable) in the ChannelTree server block.
    }
  }

  function closeStickersOutside(e: PointerEvent): void {
    if (
      pickerOpen &&
      pickerEl &&
      e.target instanceof Node &&
      !pickerEl.contains(e.target) &&
      !stickerToggleEl?.contains(e.target)
    ) {
      pickerOpen = false;
    }
    // Reaction picker closes on any press that is not on the picker or
    // its toggle button (the toggle's own handler flips it).
    if (
      reactFor &&
      e.target instanceof Element &&
      !e.target.closest('.react-picker') &&
      !e.target.closest('[data-react-toggle]')
    ) {
      reactFor = null;
    }
  }

  function onKey(e: KeyboardEvent) {
    if (e.defaultPrevented || cinema || showInvite || editorOpen || showChats || document.fullscreenElement ||
        document.querySelector('dialog[open], [role="dialog"], .lightbox')) return;
    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyK') {
      e.preventDefault();
      showSearch = true;
      pickerOpen = false;
      searchInput?.select();
    } else if (e.key === 'Escape') {
      if (pickerOpen) pickerOpen = false;
      else if (showSearch) closeSearch();
    }
  }

  // Who is typing in the current composer context (channel or this DM)?
  // Entries expire in the controller, so this list is self-cleaning.
  const typingText = $derived.by(() => {
    const now = Date.now();
    const names: string[] = [];
    for (const [key, exp] of Object.entries($typingPeers)) {
      if (exp <= now) continue;
      if (view === 'dm') {
        if (!$dmTarget || key !== `dm:${$dmTarget}`) continue;
        const p = $peers[$dmTarget];
        if (p) names.push(p.name);
      } else {
        if (key.startsWith('dm:')) continue;
        const p = $peers[key];
        if (p && p.channel === $session.channel) names.push(p.name);
      }
    }
    if (names.length === 0) return '';
    if (names.length === 1) return $tr('{name} печатает…', { name: names[0] });
    if (names.length === 2) return $tr('{name} и {name2} печатают…', { name: names[0], name2: names[1] });
    return $tr('{name} и ещё {count} печатают…', { name: names[0], count: names.length - 1 });
  });

  function isTypingPeer(p: { id: string; channel: string }): boolean {
    const now = Date.now();
    if (($typingPeers[`dm:${p.id}`] ?? 0) > now) return true;
    return p.channel === $session.channel && ($typingPeers[p.id] ?? 0) > now;
  }

  // Version 1 had no room identifier. Don't put its text in an arbitrary room.
  // A P2P code must not be written to disk, even as part of a draft key.
  const DRAFTS_KEY = 'lanvoice.chatDrafts.v2';
  // Keep this identity through a reconnect or a host migration.
  const connected = session.get();
  const ephemeral = !!connected.inviteCode || connected.addr === 'p2p';
  const room = ephemeral ? 'session' : historyKeyFor(connected);
  let drafts = $state<Record<string, string>>((() => {
    try {
      if (ephemeral) return {};
      const raw = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? '{}') as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && v) out[k] = v;
      return out;
    } catch {
      return {};
    }
  })());
  function persistDrafts(): void {
    if (ephemeral) return;
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
    } catch {
      // Storage unavailable: drafts just don't survive a restart.
    }
  }
  const scopeKey = $derived(
    view === 'channel' ? draftKey(room, $session.channel)
      : view === 'dm' && target ? draftKey(room, '', peerKey(target)) : null
  );
  let replies = $state<Record<string, ChatItem | undefined>>({});
  const replyTo = $derived(scopeKey ? replies[scopeKey] : undefined);
  const text = $derived(scopeKey ? drafts[scopeKey] ?? '' : '');
  const length = $derived(messageLength(text));
  const ready = $derived(!!scopeKey && !sending && length > 0 && length <= MESSAGE_LIMIT);
  const participantCount = $derived(1 + onlinePeers.filter((p) => p.channel === $session.channel).length);
  const unreadDMs = $derived(Object.values(dmUnread).reduce((sum, n) => sum + n, 0));

  function editDraft(value: string) {
    if (!scopeKey) return;
    if (value) drafts[scopeKey] = value;
    else delete drafts[scopeKey];
    persistDrafts();
    if (value.trim()) sendTyping(composerTarget);
  }

  /** Copy a message's text (sticker/image messages copy their label). */
  async function copyMessage(item: ChatItem): Promise<void> {
    const value = itemText(item);
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      copiedId = item.id;
      if (copiedTimer !== undefined) window.clearTimeout(copiedTimer);
      copiedTimer = window.setTimeout(() => (copiedId = null), 1600);
    } catch {
      // Clipboard unavailable: selection/copy manually still works.
    }
  }

  $effect(() => {
    if (composerTarget && !showSearch && !showChats && !cinema) input?.focus();
  });

  $effect(() => {
    if (showSearch) searchInput?.focus();
  });

  // Grow the composer with its content (up to the CSS max-height).
  // Empty text is special-cased: with field-sizing: content the empty
  // textarea initially sizes to its placeholder (an extra line), and
  // scrollHeight measures that inflated clientHeight — so drop the inline
  // height and let the CSS one-line height for the empty field apply.
  $effect(() => {
    void text;
    if (!input) return;
    if (!text) {
      input.style.height = '';
      return;
    }
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 120)}px`;
  });

  /** A message is mine by session id (live) or by stable client id
   * (persisted history from previous visits, where session ids rotated). */
  function isMine(item: ChatItem): boolean {
    return (
      item.from === $session.meId || (!!item.clientId && item.clientId === $settings.clientId)
    );
  }

  function who(id: string, clientId?: string, name?: string): { avatar: string | null } {
    if (id === $session.meId || (clientId && clientId === $settings.clientId)) {
      return { avatar: $settings.avatar };
    }
    const direct = $peers[id];
    if (direct) return { avatar: direct.avatar };
    if (clientId) {
      const byClient = Object.values($peers).find((p) => p.clientId === clientId);
      if (byClient) return { avatar: byClient.avatar };
      const cached = $authorAvatars[clientId];
      if (cached) return { avatar: cached.avatar };
    }
    // Legacy history without client ids: unique name match against the
    // current room / the author cache.
    if (name) {
      const byName = Object.values($peers).filter((p) => p.name === name);
      if (byName.length === 1) return { avatar: byName[0].avatar };
      const cachedByName = Object.values($authorAvatars).filter((a) => a.name === name);
      if (cachedByName.length === 1) return { avatar: cachedByName[0].avatar };
    }
    return { avatar: null };
  }

  /** A message author's CURRENT session id, or undefined when they are not
   * in the room right now. Historical author ids are stale session ids, so
   * fall back to the stable client id. Used by both the right-click menu
   * and the left-click "open DM" (a DM needs a live session to address). */
  function currentPeerId(id: string, clientId?: string): string | undefined {
    if ($peers[id] && id !== $session.meId && (!clientId || $peers[id].clientId === clientId)) return id;
    if (clientId) {
      return Object.values($peers).find((p) => p.clientId === clientId && p.id !== $session.meId)
        ?.id;
    }
    return undefined;
  }

  function openMenu(e: MouseEvent, id: string, clientId?: string) {
    const targetId = currentPeerId(id, clientId);
    if (!targetId) return;
    e.preventDefault();
    menu.set({ id: targetId, x: e.clientX, y: e.clientY });
  }

  const feed = $derived.by(() => {
    const entries: FeedEntry[] = [
      ...$chat.map((m): FeedEntry => ({ kind: 'chat', key: `c:${m.id}`, ts: m.ts, item: m })),
      ...$transfers.map(
        (t): FeedEntry => ({ kind: 'file', key: `f:${t.id}`, ts: t.ts, item: t })
      ),
    ];
    return entries.sort((a, b) => a.ts - b.ts);
  });

  /** Whether a DM message belongs to the conversation with the
   * currently selected person — by live session id, or by stable
   * client id so history from previous sessions (rotated session ids)
   * still lands in the right conversation. */
  function dmMatches(item: ChatItem): boolean {
    if (!item.direct || !$dmTarget) return false;
    const mine = isMine(item);
    if ((mine ? item.to : item.from) === $dmTarget) return true;
    const otherClientId = mine ? item.toClientId : item.clientId;
    return !!otherClientId && !!target && otherClientId === target.clientId;
  }

  function transferDmMatches(t: Transfer): boolean {
    if (!t.to || !$dmTarget) return false;
    if (t.from === $session.meId) return t.to === $dmTarget;
    return (
      t.from === $dmTarget ||
      (!!target && !!t.fromClientId && t.fromClientId === target.clientId)
    );
  }

  /** Legacy items written before channel tagging count as lobby (most
   * pre-tag history is lobby anyway; new items always carry a tag). */
  const itemChannelOf = (channel?: string): string => channel ?? 'lobby';
  const scopedFeed = $derived.by(() => {
    if (view === 'dm') {
      if (!target) return [];
      return feed.filter((e) =>
        e.kind === 'chat'
          ? dmMatches(e.item)
          : transferDmMatches(e.item)
      );
    }
    return feed.filter((e) =>
      e.kind === 'chat'
          ? !e.item.direct &&
            (e.item.system || itemChannelOf(e.item.channel) === $session.channel)
          : !e.item.to && itemChannelOf(e.item.channel) === $session.channel
    );
  });

  const emptyText = $derived.by(() => {
    if (view === 'dm')
      return target
        ? $tr('Личных сообщений с этим человеком пока нет.')
        : $tr('Собеседник не в сети. Откройте «Переписки», чтобы выбрать другого.');
    return $tr('В этом канале пока нет сообщений.');
  });

  // --- Unread badges per conversation -----------------------------------
  // Counted from feed entries arriving after this panel mounted (the
  // history present at mount is the read baseline). A message landing
  // in the conversation currently on screen never counts; opening a
  // conversation clears its counter.

  /** Stable key for a DM counterpart: client id when known (survives
   * session-id rotation), else the live session id. */
  function peerKey(p: { id: string; clientId: string }): string {
    return p.clientId || `id:${p.id}`;
  }

  function badgeText(n: number): string {
    return n > 99 ? '99+' : String(n);
  }

  const channelUnreadCurrent = $derived(channelUnread[$session.channel] ?? 0);

  function noteArrival(entry: FeedEntry): void {
    const reading = !cinema && !showSearch && !showChats;
    if (entry.kind === 'chat') {
      const item = entry.item;
      if (item.system || isMine(item)) return;
      if (item.direct) {
        const key = item.clientId || `id:${item.from}`;
        if (reading && view === 'dm' && target && peerKey(target) === key) return;
        dmUnread[key] = (dmUnread[key] ?? 0) + 1;
        return;
      }
      const ch = itemChannelOf(item.channel);
      if (reading && view === 'channel' && ch === $session.channel) return;
      channelUnread[ch] = (channelUnread[ch] ?? 0) + 1;
      return;
    }
    const t = entry.item;
    if (t.direction === 'out') return;
    if (t.to) {
      const key = t.fromClientId || `id:${t.from}`;
      if (reading && view === 'dm' && target && peerKey(target) === key) return;
      dmUnread[key] = (dmUnread[key] ?? 0) + 1;
      return;
    }
    const ch = itemChannelOf(t.channel);
    if (reading && view === 'channel' && ch === $session.channel) return;
    channelUnread[ch] = (channelUnread[ch] ?? 0) + 1;
  }

  const seenEntryKeys = new Set<string>();
  let unreadBaselineDone = false;
  $effect(() => {
    if ($historyLoading) {
      unreadBaselineDone = false;
      return;
    }
    const fresh = feed.filter((e) => !seenEntryKeys.has(e.key));
    seenEntryKeys.clear();
    for (const e of feed) seenEntryKeys.add(e.key);
    if (!unreadBaselineDone) {
      unreadBaselineDone = true;
      return;
    }
    untrack(() => { for (const e of fresh) noteArrival(e); });
  });

  // Opening a conversation marks it seen.
  $effect(() => {
    if (cinema || showSearch || showChats) return;
    const v = view;
    const ch = $session.channel;
    const tk = target ? peerKey(target) : null;
    untrack(() => {
      if (v === 'channel' && ch in channelUnread) {
        const next = { ...channelUnread };
        delete next[ch];
        channelUnread = next;
      }
      if (v === 'dm' && tk && tk in dmUnread) {
        const next = { ...dmUnread };
        delete next[tk];
        dmUnread = next;
      }
    });
  });

  const queryLower = $derived(query.trim().toLowerCase());

  // An active search spans the whole feed (all scopes, as before);
  // without one, the selected scope filters the feed.
  const visibleFeed = $derived.by(() => {
    if (!queryLower) return scopedFeed;
    return feed.filter((e) =>
      e.kind === 'chat'
        ? `${e.item.name} ${e.item.text} ${e.item.image?.name ?? ''} ${e.item.sticker?.name ?? ''} ${e.item.reply?.text ?? ''}`
            .toLowerCase()
            .includes(queryLower)
          : `${e.item.name} ${e.item.fromName}`.toLowerCase().includes(queryLower)
    );
  });

  // Consecutive messages from one author within a short window render
  // as a group: avatar+name only on the first, the rest follow without
  // the repeated header (hover shows their time in the gutter). Replies
  // always start a group (the quote already introduces the author), and
  // grouping is off while searching (results need their headers).
  const GROUP_WINDOW_MS = 7 * 60_000;
  const rows = $derived.by(() =>
    visibleFeed.map((entry, i) => {
      const dayLabel =
        (i === 0 || new Date(visibleFeed[i - 1].ts).toDateString() !== new Date(entry.ts).toDateString())
          ? formatDay(entry.ts)
          : null;
      const prev = i > 0 ? visibleFeed[i - 1] : undefined;
      let followUp = false;
      if (
        !queryLower &&
        !dayLabel &&
        entry.kind === 'chat' &&
        prev?.kind === 'chat' &&
        !entry.item.system &&
        !prev.item.system &&
        !entry.item.reply &&
        entry.ts - prev.ts <= GROUP_WINDOW_MS
      ) {
        const prevItem = prev.item;
        followUp =
          (!!prevItem.clientId &&
            !!entry.item.clientId &&
            prevItem.clientId === entry.item.clientId) ||
          prevItem.from === entry.item.from;
      }
      return { ...entry, dayLabel, followUp };
    })
  );

  // Broadcasts in this channel nobody is watching yet come from
  // core/stage (`streamOffers`) — the same source the stage cards render
  // from, so the chat feed entries and the stage can never disagree.

  const userResults = $derived.by(() => {
    if (!queryLower) return [];
    return Object.values($peers)
      .filter((p) => p.id !== $session.meId && p.name.toLowerCase().includes(queryLower))
      .slice(0, 8);
  });

  function pickUser(id: string) {
    showChats = false;
    closeSearch();
    openDmWith(id);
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

  /** Display text for a message in quotes/chips: sticker and image
   * messages carry no text of their own, so their label stands in. */
  function itemText(item: ChatItem): string {
    if (item.text) return item.text;
    if (item.sticker) return $tr('Стикер «{name}»', { name: item.sticker.name });
    if (item.image) return $tr('Изображение');
    return '';
  }

  function destination(item: ChatItem) {
    if (!item.direct) return itemChannelOf(item.channel) === $session.channel ? 'channel' : null;
    return isMine(item) ? currentPeerId(item.to, item.toClientId) : currentPeerId(item.from, item.clientId);
  }

  async function openMessage(item: ChatItem, reply = false) {
    const dest = destination(item);
    if (!dest) return;
    if (item.direct) pickUser(dest);
    else backToChannel();
    await tick();
    if (!scopeKey || destination(item) !== dest || (item.direct ? composerTarget !== dest : view !== 'channel')) return;
    if (reply) {
      replies[scopeKey] = item;
      input?.focus();
    } else {
      stick = false;
      jumpToMessage(item.id);
    }
  }

  function startReply(item: ChatItem) {
    void openMessage(item, true);
  }

  /** Double-click anywhere on the message block (avatar, author,
   * meta, text) replies to it. Only genuinely interactive
   * descendants are exempted, since a double-click there already
   * means something else: links (<a>), image/sticker previews and
   * the quote button (<button>), and the lightbox those previews
   * open (rendered inside the message). The hover reply button is
   * a <button> too, but its own click already calls startReply. */
  function onMsgDblClick(e: MouseEvent, item: ChatItem) {
    if ((e.target as Element).closest('button, a, .lightbox')) return;
    e.preventDefault();
    startReply(item);
  }

  function jumpToMessage(id: string) {
    document
      .getElementById(`msg-${id}`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function onPaste(e: ClipboardEvent) {
    const files = Array.from(e.clipboardData?.files ?? []).filter((f) =>
      f.type.startsWith('image/')
    );
    if (!files.length) return;
    // In the DM scope with nobody selected there is nowhere to send:
    // let the paste fall through as plain text instead.
    if (!scopeKey || cinema || showSearch) return;
    const recipient = composerTarget;
    const scope = scopeKey;
    e.preventDefault();
    for (const file of files) {
      if (scope !== scopeKey || recipient !== composerTarget) break;
      await sendPastedImage(file, recipient);
    }
  }

  // Stick to the bottom only while the reader is already there; otherwise
  // count unseen messages and offer a jump button instead of yanking the
  // scroll position away from history being read. The button appears
  // whenever the reader is away from the bottom — with the counter when
  // new messages arrived below, plain ('К последним') otherwise. The one
  // exception is my own message: sending it always puts me at the end.
  let stick = $state(true);
  let belowUnread = $state(0);

  function onScroll(): void {
    if (!box) return;
    stick = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    if (stick) {
      belowUnread = 0;
      newFromKey = null;
    }
  }

  function jumpToBottom(): void {
    stick = true;
    belowUnread = 0;
    if (box) box.scrollTop = box.scrollHeight;
  }

  // Watching a stream, folding the sidebar or opening a reply changes the
  // viewport even when the feed itself is unchanged.
  $effect(() => {
    const el = box;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (stick && !showSearch && !cinema) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  });

  let shown = -1;
  $effect(() => {
    const count = scopedFeed.length;
    if (count === shown) return;
    const added = shown < 0 ? 0 : count - shown;
    const firstAdded = added > 0 && shown >= 0 ? scopedFeed[shown] : undefined;
    // My own message (sent here or pasted/dropped in) always lands at the
    // end, even when I had scrolled up to read history; somebody else's
    // only bumps the counter below.
    const ownAdded =
      added > 0 &&
      scopedFeed
        .slice(shown)
        .some((e) => (e.kind === 'chat' ? isMine(e.item) : e.item.direction === 'out'));
    shown = count;
    if (ownAdded) {
      stick = true;
      newFromKey = null;
    } else if (!stick && firstAdded && !newFromKey) {
      // First message landing below a scrolled-up reader becomes the
      // 'Новые сообщения' divider until the reader catches up.
      newFromKey = firstAdded.key;
    }
    void tick().then(() => {
      if (!box || showSearch) return;
      if (stick) {
        box.scrollTop = box.scrollHeight;
        belowUnread = 0;
      } else if (added > 0) {
        belowUnread += added;
      }
    });
  });

  // Switching conversation starts at its end, not mid-history.
  $effect(() => {
    void scopeKey;
    void cinema;
    void showSearch;
    stick = true;
    belowUnread = 0;
    newFromKey = null;
    void tick().then(() => {
      if (box && stick) box.scrollTop = showSearch ? 0 : box.scrollHeight;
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
          !!scopeKey && !cinema && !showChats && !showSearch && !showInvite && !editorOpen &&
          !!rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;

        if (payload.type === 'enter' || payload.type === 'over') {
          dragging = overPanel;
          return;
        }

        dragging = false;
        if (overPanel && payload.paths.length > 0) {
          void sendFiles(payload.paths, composerTarget);
        }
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

  async function submit(sticker?: StickerInfo): Promise<void> {
    const key = scopeKey;
    if (!key || sending || (!sticker && !ready) || showSearch || cinema) return;
    const value = text;
    const quoted = replyTo;
    const reply = quoted
      ? { id: quoted.id, from: quoted.from, name: quoted.name, text: itemText(quoted) }
      : null;
    sending = true;
    try {
      const ok = sticker
        ? await sendStickerMessage(sticker, composerTarget, reply)
        : composerTarget
          ? await sendDirect(composerTarget, value, reply)
          : await sendChat(value, reply);
      if (!ok) return;
      // Sending puts me at the end right away (stick stays on for the
      // echo landing in the feed, which scrolls again — see above).
      jumpToBottom();
      if (quoted && replies[key]?.id === quoted.id) delete replies[key];
      if (sticker) pickerOpen = false;
      else if (drafts[key] === value) {
        delete drafts[key];
        persistDrafts();
      }
    } finally {
      sending = false;
    }
  }
</script>

<svelte:window onpointerdown={closeStickersOutside} onkeydown={onKey} />

<div class="chat" bind:this={root}>
  <div class="room-header" bind:this={stripEl}>
    {#if compact}
      <button class="action" title={$tr('Каналы и участники')} onclick={onmenu}><Icon name="users" size={18} /></button>
    {/if}
    {#if view !== 'channel'}
      <button class="action" title={$tr('Вернуться в #{currentChannelName}', { currentChannelName })} onclick={backToChannel}>
        <Icon name="back" size={18} />
        {#if channelUnreadCurrent}<b class="scope-badge">{badgeText(channelUnreadCurrent)}</b>{/if}
      </button>
    {:else if !compact}
      <span class="hash"><Icon name="hash" size={22}/></span>
    {/if}
    <div class="heading">
      <strong>{view === 'dm' ? target?.name || $tr('Переписка') : view === 'music' ? $tr('Музыка') : currentChannelName}</strong>
      <small>{view === 'dm' ? $tr('Личная переписка') : $tr('В канале · {participantCount}', { participantCount })}</small>
    </div>
    <button class="action" class:chosen={showSearch} title={$tr('Поиск')} aria-label={$tr('Поиск')}
      aria-expanded={showSearch} onclick={() => showSearch ? closeSearch() : (showSearch = true)}>
      <Icon name="search" size={17} />
    </button>
    {#if compact}
      <button class="action" title={$tr('Переписки')} onclick={() => (showChats = true)}>
        <Icon name="message" size={17}/>
        {#if unreadDMs}<b class="scope-badge">{badgeText(unreadDMs)}</b>{/if}
      </button>
    {/if}
    <button class="action invite" class:solo={inviteSolo} bind:this={inviteTileEl} title={inviteTileTitle}
      disabled={!$session.hosting && !participantJoinValue} onclick={() => void onInviteTile()}>
      <Icon name={!$session.hosting && inviteCopied ? 'check' : 'user-plus'} size={17} />
      <span>{inviteLabel}</span>
    </button>
    {#if inviteCopied && !$session.hosting}
      <div
        class="invite-toast panel"
        role="status"
        bind:this={inviteToastEl}
        style:left={`${inviteToastLeft}px`}
        transition:fade={{ duration: ms(150) }}
      >
        <span class="toast-check"><Icon name="check" size={14} /></span>
        <span>{inviteCopiedText}</span>
      </div>
    {/if}
  </div>

  {#if showSearch}
    <div class="search-row" in:slide={{ duration: ms(170), easing: cubicOut }}>
      <input
        class="input"
        bind:this={searchInput}
        bind:value={query}
        placeholder={$tr('Поиск во всех переписках')}
        onkeydown={(e) => {
          if (e.key === 'Escape') closeSearch();
          else if (e.key === 'Enter' && userResults.length === 1) pickUser(userResults[0].id);
        }}
      />
      <button class="action" title={$tr('Закрыть поиск')} onclick={closeSearch}><Icon name="close" size={14} /></button>
    </div>
    {#if userResults.length > 0}
      <div class="search-users" in:slide={{ duration: ms(170), easing: cubicOut }}>
        {#each userResults as u (u.id)}
          <button class="user-hit" onclick={() => pickUser(u.id)}>
            <Avatar name={u.name} src={u.avatar} size={27} />
            <span class="user-name">{u.name}</span>
            <span class="dim small-text">{$tr('личное сообщение')}</span>
          </button>
        {/each}
      </div>
    {/if}
  {/if}

  <dialog class="conversations" bind:this={conversations} aria-label={$tr('Переписки')} oncancel={cancelDialog} onclose={() => (showChats = false)}>
    <div class="win-scroll">
    <header>
      <strong>{$tr('Переписки')}</strong>
      <DialogCloseButton onclick={() => closeDialog(conversations)} />
    </header>
    <button class="user-hit" onclick={() => { showChats = false; backToChannel(); }}>
      <Icon name="hash" size={20} /><span class="user-name">{currentChannelName}</span>
      {#if channelUnreadCurrent}<b class="scope-badge">{badgeText(channelUnreadCurrent)}</b>{/if}
    </button>
    {#each onlinePeers as p (p.id)}
      {@const count = dmUnread[peerKey(p)] ?? 0}
      <button class="user-hit" onclick={() => pickUser(p.id)}>
        <Avatar name={p.name} src={p.avatar} size={32} speaking={p.speaking} />
        <span class="user-name">{p.name}</span>
        <small class="dim">{isTypingPeer(p) ? $tr('печатает…') : drafts[draftKey(room, '', peerKey(p))] ? $tr('Черновик') : '#' + channelNameOf(p.channel)}</small>
        {#if count}<b class="scope-badge">{badgeText(count)}</b>{/if}
      </button>
    {:else}
      <p class="dim">{$tr('Пока в комнате только вы.')}</p>
    {/each}
    </div>
  </dialog>

  {#if view === 'channel' && !showSearch}
    <LiveOffers />
  {/if}

  {#snippet richText(value: string)}
    {#each textParts(value === MISSING_STICKER_TEXT ? $tr(value) : value) as part, i (i)}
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

  {#if view === 'music' && musicEnabled && !showSearch}
    <MusicPanel />
  {:else}
  <div class="messages" bind:this={box} onscroll={onScroll}>
    {#each rows as entry (entry.key)}
      {#if entry.dayLabel}
        <div class="day-sep"><span>{entry.dayLabel}</span></div>
      {/if}
      {#if entry.key === newFromKey && !queryLower}
        <div class="new-sep"><span>{$tr('Новые сообщения')}</span></div>
      {/if}
      {#if entry.kind === 'chat'}
        {#if entry.item.system}
          <div class="system dim">
            <span class="sys-time" title={formatDay(entry.item.ts)}>{formatTime(entry.item.ts)}</span>
            {@render richText(entry.item.text)}
          </div>
        {:else}
          {@const w = who(entry.item.from, entry.item.clientId, entry.item.name)}
          {@const dmId = currentPeerId(entry.item.from, entry.item.clientId)}
          {@const sp = dmId ? ($peers[dmId]?.speaking ?? false) : false}
          <div
            class="msg"
            id={`msg-${entry.item.id}`}
            class:direct={entry.item.direct}
            class:follow={entry.followUp}
            class:own={isMine(entry.item)}
            role="presentation"
            ondblclick={(e) => onMsgDblClick(e, entry.item)}
          >
            <span
              class="avatar-hit"
              role="presentation"
              title={dmId ? $tr('Личное сообщение') : ''}
              onclick={() => dmId && pickUser(dmId)}
              oncontextmenu={(e) => openMenu(e, entry.item.from, entry.item.clientId)}
            >
              <Avatar name={entry.item.name} src={w.avatar} size={34} speaking={sp} />
              {#if entry.followUp}<span class="gtime">{formatTime(entry.item.ts)}</span>{/if}
            </span>
            <div class="body">
              <div class="meta">
                <b
                  class="author"
                  role="presentation"
                  title={dmId ? $tr('Личное сообщение') : ''}
                  onclick={() => dmId && pickUser(dmId)}
                  oncontextmenu={(e) => openMenu(e, entry.item.from, entry.item.clientId)}>{@render richText(isMine(entry.item) ? $tr('Вы') : entry.item.name)}</b
                >
                {#if entry.item.direct}
                  <span class="tag">
                    {isMine(entry.item)
                      ? $tr('ЛС → {toName}', { toName: entry.item.toName })
                      : $tr('ЛС → вам')}
                  </span>
                {:else if queryLower}
                  <span class="tag">#{channelNameOf(itemChannelOf(entry.item.channel))}</span>
                {/if}
                {#if queryLower && destination(entry.item)}
                  <button class="open-hit" onclick={() => void openMessage(entry.item)}>{$tr('К сообщению')}</button>
                {/if}
                <span class="dim" title={formatDay(entry.item.ts)}>{formatTime(entry.item.ts)}</span>
              </div>
              {#if entry.item.reply}
                <button
                  class="quote"
                  title={$tr('Перейти к цитируемому сообщению')}
                  onclick={() => jumpToMessage(entry.item.reply!.id)}
                >
                  <b>{entry.item.reply.name}</b>
                  <span>{entry.item.reply.text}</span>
                </button>
              {/if}
              {#if entry.item.sticker}
                <StickerMessage image={entry.item.sticker.image} name={entry.item.sticker.name} />
                {#if entry.item.text}
                  <div class="text">{@render richText(entry.item.text)}</div>
                {/if}
              {:else if entry.item.image}
                <ImageMessage path={entry.item.image.path} name={entry.item.image.name} />
              {:else}
                <div class="text">{@render richText(entry.item.text)}</div>
              {/if}
              {#if entry.item.reactions && entry.item.reactions.length > 0}
                <div class="reacts">
                  {#each entry.item.reactions as r (r.emoji)}
                    <button
                      class="react-chip"
                      class:on={r.by.includes($settings.clientId)}
                      title={r.by.includes($settings.clientId) ? $tr('Убрать мою реакцию') : $tr('Добавить реакцию')}
                      onclick={() => sendReaction(entry.item.id, r.emoji)}
                      ><span class="react-emoji">{r.emoji}</span><span class="react-count"
                        >{r.by.length}</span
                      ></button
                    >
                  {/each}
                </div>
              {/if}
            </div>
            <div class="msg-actions">
              <button
                class="msg-act"
                data-react-toggle
                title={$tr('Реакция')}
                onclick={() => (reactFor = reactFor === entry.item.id ? null : entry.item.id)}
              >
                <Icon name="sticker" size={14} />
              </button>
              <button class="msg-act" disabled={!destination(entry.item)} title={destination(entry.item) ? $tr('Ответить') : $tr('Откройте канал или дождитесь собеседника')} onclick={() => startReply(entry.item)}>
                <Icon name="reply" size={14} />
              </button>
              <button
                class="msg-act"
                class:copied={copiedId === entry.item.id}
                title={copiedId === entry.item.id ? $tr('Скопировано') : $tr('Копировать текст')}
                onclick={() => void copyMessage(entry.item)}
              >
                <Icon name={copiedId === entry.item.id ? 'check' : 'copy'} size={14} />
              </button>
            </div>
            {#if reactFor === entry.item.id}
              <div class="react-picker" role="menu" aria-label={$tr('Реакции')}>
                {#each REACTIONS as emoji (emoji)}
                  <button
                    title={$tr('Реакция')}
                    onclick={(e) => {
                      e.stopPropagation();
                      sendReaction(entry.item.id, emoji);
                      reactFor = null;
                    }}>{emoji}</button
                  >
                {/each}
              </div>
            {/if}
          </div>
        {/if}
      {:else}
        <FileCard transfer={entry.item} />
      {/if}
    {/each}
    {#if queryLower && visibleFeed.length === 0}
      <div class="dim system">{userResults.length ? $tr('Нет совпадений в сообщениях') : $tr('Ничего не найдено')}</div>
    {:else if visibleFeed.length === 0}
      <div class="dim system">{emptyText}</div>
    {/if}
  </div>

  {#if !stick && !showSearch}
    <button
      class="jump"
      class:has-unread={belowUnread > 0}
      title={$tr('Перейти к последним сообщениям')}
      out:fade={{ duration: ms(140) }}
      onclick={jumpToBottom}
    >
      <span>{belowUnread > 0 ? $tr('Новые сообщения') : $tr('К последним')}</span>
      {#if belowUnread > 0}
        {#key belowUnread}<span class="jump-count">{belowUnread}</span>{/key}
      {/if}
      <span class="jump-arrow" aria-hidden="true"><Icon name="chevron-down" size={14} /></span>
    </button>
  {/if}

  {#if !showSearch}
  {#if replyTo}
    <div class="reply-chip" in:slide={{ duration: ms(170), easing: cubicOut }}>
      <Icon name="reply" size={14} />
      <span class="reply-chip-text"><b>{replyTo.name}:</b> {itemText(replyTo)}</span>
      <button class="x" title={$tr('Отменить ответ')} onclick={() => { if (scopeKey) delete replies[scopeKey]; }}>
        <Icon name="close" size={13} />
      </button>
    </div>
  {/if}

  {#if typingText}
    <div class="typing" role="status" in:slide={{ duration: ms(170), easing: cubicOut }}>
      <span class="tdots" aria-hidden="true"><span></span><span></span><span></span></span>
      <span>{typingText}</span>
    </div>
  {/if}

  <div class="recipient" class:personal={view === 'dm'}>
    <Icon name={view === 'dm' ? 'lock' : 'hash'} size={13} />
    <span>{view === 'dm' ? target ? $tr('Лично · {name}', { name: target.name }) : $tr('Собеседник не в сети') : $tr('Всем в #{currentChannelName}', { currentChannelName })}</span>
    {#if length >= 1600}
      <b class:excess={length > MESSAGE_LIMIT}>{length} / {MESSAGE_LIMIT}</b>
    {/if}
  </div>
  <div class="composer">
    <button
      class="icon-btn attach"
      title={view === 'dm' ? $tr('Отправить файлы личным сообщением') : $tr('Отправить файлы в канал')}
      disabled={view === 'dm' && !target}
      onclick={() => pickFilesFor(composerTarget)}
    >
      <Icon name="clip" />
    </button>
    <button
      bind:this={stickerToggleEl}
      class="icon-btn sticker-toggle"
      class:active={pickerOpen}
      title={$tr('Стикеры')}
      disabled={view === 'dm' && !target}
      onclick={() => (pickerOpen = !pickerOpen)}
    >
      <Icon name="sticker" />
    </button>
    <textarea
      class="input"
      rows="1"
      placeholder={$tr('Написать сообщение…')}
      disabled={view === 'dm' && !target}
      bind:this={input}
      value={text}
      oninput={(e) => editDraft(e.currentTarget.value)}
      onpaste={onPaste}
      onkeydown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          void submit();
        }
      }}
    ></textarea>
    <button
      class="icon-btn"
      class:send-ready={ready}
      title={length > MESSAGE_LIMIT ? $tr('Сократите сообщение') : $tr('Отправить')}
      disabled={!ready}
      onclick={() => void submit()}><Icon name="send" /></button
    >
  </div>
  {/if}
  {/if}

  {#if pickerOpen && !showSearch && view !== 'music'}
    <div bind:this={pickerEl}>
      <StickerPicker
        disabled={view === 'dm' && !target}
        onSend={(sticker) => void submit(sticker)}
        onEditPacks={() => (editorOpen = true)}
      />
    </div>
  {/if}

  {#if editorOpen}
    <StickerEditor onClose={() => (editorOpen = false)} />
  {/if}

  {#if dragging}
    <div class="dropzone" transition:fade={{ duration: ms(160) }}>
      <Icon name="clip" size={30} />
      <div>{$tr('Отпустите, чтобы отправить файлы')}</div>
    </div>
  {/if}
</div>

{#if showInvite}
  <InviteDialog onclose={() => (showInvite = false)} />
{/if}

<style>
  .chat {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    container-type: inline-size;
  }
  .room-header, .action, .heading, .hash, .conversations header, .recipient, .invite-toast {
    display:flex; align-items:center; gap:8px;
  }
  .room-header {
    background:var(--side);
    position:relative; height:var(--room-head); flex:none;
    padding:0 var(--chat-padding); border-bottom:1px solid var(--border);
  }
  .hash { color:var(--accent); padding-right:3px; }
  .heading { flex:1; min-width:0; flex-direction:column; align-items:stretch; gap:2px; }
  .heading strong, .heading small, .recipient span, .conversations small {
    overflow:hidden; text-overflow:ellipsis; white-space:nowrap;
  }
  .heading strong { font-size:17px; font-weight:650; }
  .heading small { color:var(--text-dim); font-size:12px; }
  .action, .open-hit {
    position:relative; background:var(--surface); border:1px solid var(--border); padding:0 9px;
    color:var(--text-dim); font-weight:500; height:35px; cursor:pointer; border-radius:10px; font-size:13px;
  }
  .open-hit { color:var(--accent); height:24px; font-size:12px; }
  .action:hover, .action.chosen, .open-hit:hover { color:var(--accent); border-color:var(--accent); }
  .action.invite { color:var(--accent); background:var(--soft); border-color:transparent; }
  .action.invite:hover, .action.invite.solo { color:var(--accent-text); background:var(--accent); }
  .action.invite:not(.solo) span { display:none; }
  .scope-badge {
    color:var(--accent-text); background:var(--accent); padding:1px 5px; font-size:11px; border-radius:9px;
  }
  .action .scope-badge { position:absolute; top:-6px; right:-4px; }
  .invite-toast { position:absolute; top:calc(100% + 6px); padding:8px; z-index:4; color:var(--live); font-size:12px; }
  .conversations {
    width:min(390px,90%); max-height:80%; padding:15px; border-radius:18px;
    /* Frame clips; .win-scroll inside does the scrolling (see theme.css). */
    overflow:hidden; display:flex; flex-direction:column;
    color:var(--text); background:var(--bg-elev); border:1px solid var(--border);
    box-shadow:0 16px 42px #0005;
  }
  .conversations::backdrop { background:var(--backdrop); }
  .conversations header { justify-content:space-between; font-size:17px; margin:0 0 12px 10px; }
  .conversations .user-hit { border-radius:12px; width:100%; padding:10px; }
  .conversations small { max-width:40%; }
  @container (max-width:580px) {
    .action span { display:none; }
    .room-header { gap:5px; }
    .heading strong { font-size:15px; }
    .action { padding:0; width:32px; height:32px; justify-content:center; }
  }
  @container (max-width:355px) {
    .hash { display:none; }
    .action { width:28px; height:30px; }
    .heading small { font-size:11px; }
  }
  .search-row {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border-bottom: 1px solid var(--border);
  }
  .search-row .input {
    flex: 1;
    min-width: 0;
    padding: 5px 9px;
    font-size: 13px;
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
  .new-sep {
    display: flex;
    align-items: center;
    gap: 10px;
    color: var(--danger);
    font-size: 11px;
    font-weight: 700;
  }
  .new-sep::before,
  .new-sep::after {
    content: '';
    flex: 1;
    height: 1px;
    background: color-mix(in srgb, var(--danger) 55%, transparent);
  }
  .new-sep span {
    padding: 1px 8px;
    border-radius: 8px;
    background: var(--bg-elev);
    border: 1px solid color-mix(in srgb, var(--danger) 55%, transparent);
  }
  .messages {
    flex: 1;
    min-height: 0;
    scroll-padding-block: 10px;
    overflow-y: auto;
    padding:18px var(--chat-padding);
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .messages > :global(*) { flex-shrink:0; }
  .system {
    font-size: 13px;
    text-align: center;
  }
  .sys-time {
    margin-right: 6px;
    font-size: 11px;
    white-space: nowrap;
  }
  .msg {
    position: relative;
    display: flex;
    gap: 12px;
    align-items: flex-start;
    /* Hover surface without layout shift: the padding is always there,
     * only the background appears. Negative side margins keep the text
     * column aligned with unpadded siblings (files, offers). */
    padding: 3px 7px;
    margin: 0 -7px;
    border-radius: 8px;
  }
  .msg:hover {
    background: color-mix(in srgb, var(--bg-hover) 55%, transparent);
  }
  /* Group follow-up: tighter to its header above, avatar/name/time
   * hidden (the gutter time appears on hover instead). */
  .msg.follow {
    margin-top: -7px;
  }
  .msg.follow .avatar-hit {
    visibility: hidden;
  }
  .msg.follow .meta {
    display: none;
  }
  .msg.own .author {
    color: var(--accent);
  }
  .avatar-hit {
    position: relative;
    display: inline-flex;
    flex: none;
    cursor: pointer;
  }
  /* Gutter time for group follow-ups: visible overrides the hidden
   * avatar column, shown only while the message is hovered. */
  .gtime {
    visibility: visible;
    position: absolute;
    right: 0;
    top: 3px;
    width: 34px;
    text-align: right;
    font-size: 10px;
    color: var(--text-dim);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.12s;
  }
  .msg:hover .gtime {
    opacity: 1;
  }
  /* Floating hover toolbar (reaction / reply / copy), top-right of the
   * message — also reachable by keyboard via :focus-within. */
  .msg-actions {
    position: absolute;
    top: -13px;
    right: 2px;
    z-index: 6;
    display: flex;
    gap: 2px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 3px;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.13s;
  }
  .msg:hover .msg-actions,
  .msg:focus-within .msg-actions {
    opacity: 1;
    pointer-events: auto;
  }
  .msg-act {
    width: 26px;
    height: 26px;
    display: grid;
    place-items: center;
    padding: 0;
    border: 0;
    border-radius: 7px;
    background: transparent;
    color: var(--text-dim);
    cursor: pointer;
  }
  .msg-act:hover {
    background: var(--bg-hover);
    color: var(--accent);
  }
  .msg-act.copied {
    color: var(--ok);
  }
  .react-picker {
    position: absolute;
    top: -54px;
    right: 2px;
    z-index: 7;
    display: flex;
    gap: 3px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 5px;
    box-shadow: 0 10px 24px rgba(0, 0, 0, 0.4);
    animation: lv-menu-in 0.14s var(--ease-out) backwards;
  }
  .react-picker button {
    width: 34px;
    height: 34px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    font-size: 18px;
    line-height: 1;
    cursor: pointer;
    transition:
      transform 0.12s var(--ease-out),
      background-color 0.12s var(--ease-out);
  }
  .react-picker button:hover {
    background: color-mix(in srgb, var(--accent) 22%, transparent);
    transform: scale(1.15);
  }
  .react-picker button:active {
    transform: scale(0.9);
  }
  .reacts {
    display: flex;
    gap: 5px;
    flex-wrap: wrap;
    margin-top: 6px;
  }
  .react-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 10px 3px 8px;
    border: 0;
    border-radius: 999px;
    background: color-mix(in srgb, var(--accent) 12%, var(--bg-input));
    color: var(--text);
    font-size: 14px;
    line-height: 1.4;
    cursor: pointer;
    transition:
      transform 0.12s var(--ease-out),
      background-color 0.12s var(--ease-out);
    animation: lv-badge-pop 0.2s var(--ease-out) backwards;
  }
  .react-chip:hover {
    background: color-mix(in srgb, var(--accent) 24%, var(--bg-input));
  }
  .react-chip:active {
    transform: scale(0.92);
  }
  .react-chip.on {
    background: var(--accent);
    color: var(--accent-text);
  }
  .react-chip.on:hover {
    background: var(--accent);
    filter: brightness(1.08);
  }
  .react-emoji {
    font-size: 14px;
    line-height: 1;
  }
  .react-count {
    font-size: 12px;
    font-weight: 600;
    color: var(--text-dim);
  }
  .react-chip.on .react-count {
    color: inherit;
    font-weight: 700;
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
    flex-wrap:wrap;
    font-size: 13px;
    display: flex;
    align-items: baseline;
    gap: 9px;
  }
  .tag {
    color: var(--accent);
    font-weight: 600;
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
  .typing {
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 14px;
    color: var(--text-dim);
    font-size: 12px;
  }
  .tdots {
    display: inline-flex;
    gap: 3px;
    align-items: center;
  }
  .tdots span {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--text-dim);
    animation: typing-bounce 1.1s infinite ease-in-out;
  }
  .tdots span:nth-child(2) {
    animation-delay: 0.15s;
  }
  .tdots span:nth-child(3) {
    animation-delay: 0.3s;
  }
  @keyframes typing-bounce {
    0%,
    60%,
    100% {
      transform: translateY(0);
      opacity: 0.45;
    }
    30% {
      transform: translateY(-3px);
      opacity: 1;
    }
  }
  .recipient {
    font-size:12px; color:var(--text-dim); padding:6px var(--chat-padding) 8px; gap:5px;
  }
  .recipient.personal { color:var(--accent); }
  .recipient b { white-space:nowrap; margin-left:auto; font-weight:500; }
  .recipient .excess { color:var(--danger); }
  .composer {
    display:flex; align-items:flex-end; gap:4px; margin:0 var(--chat-padding) 16px; padding:8px;
    background:var(--bg-input); border:1px solid var(--border); border-radius:16px;
  }
  .composer:focus-within { border-color:color-mix(in srgb,var(--accent) 65%,var(--border)); }
  .composer .icon-btn {
    flex:none; width:36px; height:36px; padding:0; color:var(--text-dim);
    border:0; background:transparent; border-radius:11px;
  }
  .composer .icon-btn.active, .composer .icon-btn:hover:not(:disabled) { background:var(--bg-hover); color:var(--accent); }
  .composer textarea.input {
    resize:none; height:36px; flex:1; min-width:0; max-height:120px; margin:0;
    padding:7px 6px; font-size:14.5px; line-height:22px; background:none;
    overflow-y:auto; border:0; outline:0; box-shadow:none;
  }
  .composer textarea::placeholder { color:var(--text-dim); }
  .composer .icon-btn:disabled { opacity:0.55; cursor:default; }
  @container (max-width:420px) {
    .composer { padding:5px; gap:1px; margin-bottom:10px; }
    .composer .icon-btn { width:28px; }
    .composer textarea.input { font-size:13px; padding-inline:3px; }
  }
  /* Jump-to-latest pill: frosted glass by default, accent-filled when
     new messages are waiting below. */
  .jump {
    position: absolute;
    right: 16px;
    bottom:108px;
    z-index: 3;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    /* Never wider than the panel minus its side margins: in a squeezed
     * panel the label truncates instead of spilling past the edge. */
    max-width: calc(100% - 24px);
    padding: 6px 6px 6px 14px;
    border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border));
    border-radius: 999px;
    background: color-mix(in srgb, var(--bg-elev) 88%, transparent);
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    letter-spacing: 0.01em;
    white-space: nowrap;
    cursor: pointer;
    box-shadow:
      0 10px 28px rgba(0, 0, 0, 0.32),
      0 2px 8px rgba(0, 0, 0, 0.18);
    backdrop-filter: blur(10px) saturate(1.25);
    -webkit-backdrop-filter: blur(10px) saturate(1.25);
    transition:
      transform 0.18s var(--ease-out),
      border-color 0.18s ease,
      background-color 0.18s ease,
      box-shadow 0.18s ease,
      filter 0.18s ease;
  }
  .jump:hover {
    transform: translateY(-1px);
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 16%, var(--bg-elev));
    box-shadow:
      0 14px 32px rgba(0, 0, 0, 0.34),
      0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent);
  }
  .jump:active {
    transform: translateY(0) scale(0.97);
  }
  .jump.has-unread {
    border-color: var(--accent);
    background: var(--accent);
    color: var(--accent-text);
    box-shadow:
      0 10px 28px color-mix(in srgb, var(--accent) 42%, transparent),
      0 2px 8px rgba(0, 0, 0, 0.22);
  }
  .jump.has-unread:hover {
    filter: brightness(1.09);
    background: var(--accent);
  }
  .jump > span:first-child {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .jump-count {
    flex: none;
    min-width: 20px;
    height: 20px;
    padding: 0 6px;
    border-radius: 999px;
    background: var(--bg-elev);
    color: var(--accent);
    font-size: 11px;
    font-weight: 700;
    line-height: 20px;
    text-align: center;
    animation: lv-badge-pop 0.34s var(--ease-spring) backwards;
  }
  .jump-arrow {
    flex: none;
    display: grid;
    place-items: center;
    flex: none;
    width: 24px;
    height: 24px;
    border-radius: 50%;
    background: var(--accent);
    color: var(--accent-text);
    animation: lv-jump-bob 1.8s ease-in-out infinite;
  }
  .jump.has-unread .jump-arrow {
    background: color-mix(in srgb, var(--accent-text) 24%, transparent);
    color: var(--accent-text);
  }
  @keyframes lv-jump-bob {
    0%,
    100% {
      transform: translateY(0);
    }
    50% {
      transform: translateY(2px);
    }
  }
  .attach {
    color: var(--accent);
  }
  .sticker-toggle.active {
    background: var(--bg-hover);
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
  .scope-badge {
    animation: lv-badge-pop 0.34s var(--ease-spring) backwards;
  }
  .composer .icon-btn.send-ready {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
    animation: lv-send-ready 0.36s var(--ease-spring);
  }
</style>
