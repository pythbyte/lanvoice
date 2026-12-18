<script lang="ts">
  import { cubicOut } from 'svelte/easing';
  import { fade, slide } from 'svelte/transition';
  import { ms } from './motion';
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
  import { streamOffers, watchOffer, type StreamOffer } from '../core/stage';
  import {
    authorAvatars,
    channels,
    chat,
    chatView,
    dmTarget,
    menu,
    musicState,
    peers,
    session,
    transfers,
    typingPeers,
    type ChatItem,
    type ChatView,
    type Transfer
  } from '../core/state';
  import Avatar from './Avatar.svelte';
  import FileCard from './FileCard.svelte';
  import ImageMessage from './ImageMessage.svelte';
  import Icon from './Icon.svelte';
  import InviteDialog from './InviteDialog.svelte';
  import MusicPanel from './MusicPanel.svelte';
  import StickerEditor from './StickerEditor.svelte';
  import StickerMessage from './StickerMessage.svelte';
  import StickerPicker from './StickerPicker.svelte';
  import { formatDay, formatTime } from './format';

  type FeedEntry =
    | { kind: 'chat'; key: string; ts: number; item: ChatItem }
    | { kind: 'file'; key: string; ts: number; item: Transfer }
    | {
        kind: 'offer';
        key: string;
        ts: number;
        item: StreamOffer;
        /** The same peer's other-kind offer (screen+camera at once),
         * merged into this one feed card; the stage keeps separate
         * windows per kind — only the chat message is combined. */
        also?: StreamOffer;
      };

  let text = $state('');
  let box = $state<HTMLDivElement>();
  let root = $state<HTMLDivElement>();
  let dragging = $state(false);
  let input = $state<HTMLTextAreaElement>();
  let replyTo = $state<ChatItem | null>(null);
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
  const REACTIONS = ['\u2764\uFE0F', '\u{1F525}', '\u{1F44D}', '\u{1F602}', '\u{1F62E}', '\u{1F44F}'];
  // First unseen message (divider) while scrolled away from the bottom.
  let newFromKey = $state<string | null>(null);
  // Live textarea width (CSS px) driving the one-line placeholder fit.
  let inputW = $state(100000);

  const target = $derived($dmTarget ? ($peers[$dmTarget] ?? null) : null);

  // Conversation scope chosen in the scope strip above the feed: the
  // current channel (first tile) or a DM counterpart (avatar tiles).
  // The composer routes by scope, and `dmTarget` (last DM counterpart)
  // is retained while the channel is shown so switching back returns
  // to the same person.
  const view = $derived($chatView);
  // YouTube music lives behind Settings → «Экспериментальные функции»
  // (inside developer mode); without it the tab, panel and player
  // do not exist in the UI at all.
  const musicEnabled = $derived($debugKeyPresent && experimentalFeaturesEnabled($settings));
  const currentChannelName = $derived(
    $channels.find((c) => c.id === $session.channel)?.name ?? 'Канал'
  );
  const composerTarget = $derived(view === 'dm' ? $dmTarget : null);
  const onlinePeers = $derived.by(() =>
    Object.values($peers)
      .filter((p) => p.id !== $session.meId)
      .sort(
        (a, b) =>
          Number(a.channel !== $session.channel) - Number(b.channel !== $session.channel) ||
          a.name.localeCompare(b.name, 'ru')
      )
  );

  function channelNameOf(id: string): string {
    return $channels.find((c) => c.id === id)?.name ?? id;
  }

  function selectView(v: ChatView): void {
    chatView.set(v);
  }

  function pickDmPerson(id: string): void {
    if (!id) return;
    dmTarget.set(id);
    chatView.set('dm');
  }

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
    $session.inviteCode ? 'Ссылка на вход скопирована' : 'Адрес входа скопирован'
  );
  const inviteTileTitle = $derived(
    $session.hosting
      ? 'Пригласить друга'
      : inviteCopied
        ? inviteCopiedText
        : $session.inviteCode
          ? 'Скопировать ссылку на вход'
          : 'Скопировать адрес входа'
  );
  /** Adaptive invite tile: alone in the room (no other online peers)
   * it expands into the labelled accent pill; as soon as someone is
   * online it collapses back to the quiet user-plus tile (the label
   * span is always in the DOM and collapses via CSS max-width). The
   * label also reports a participant's successful copy. */
  const inviteSolo = $derived(onlinePeers.length === 0);
  const inviteLabel = $derived(
    !$session.hosting && inviteCopied ? 'Скопировано' : 'Пригласить друга'
  );

  // Edge fades for the tile scroller: a side is faded only while more
  // tiles are hidden beyond it, so tiles melt away under the pinned
  // invite/search buttons instead of being cut off hard.
  let tilesEl = $state<HTMLDivElement>();
  let fadeLeft = $state(false);
  let fadeRight = $state(false);

  function updateTileFades(): void {
    const el = tilesEl;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    fadeLeft = el.scrollLeft > 1;
    fadeRight = el.scrollLeft < max - 1;
  }

  $effect(() => {
    // Re-measure when the peer set changes (container resizes are
    // covered by the ResizeObserver effect below).
    void onlinePeers.length;
    void $session.channel;
    updateTileFades();
  });

  $effect(() => {
    const el = tilesEl;
    if (!el) return;
    const ro = new ResizeObserver(updateTileFades);
    ro.observe(el);
    updateTileFades();
    return () => ro.disconnect();
  });

  /** A plain vertical mouse wheel does not scroll a horizontal-only
   * container in WebView2/Chromium — translate it to scrollLeft when
   * the tiles actually overflow, and leave the event alone at the
   * edges (or when everything fits) so normal scroll chaining still
   * works. Mirrors the channel chips in ChannelTree. */
  function onTilesWheel(e: WheelEvent): void {
    const el = tilesEl;
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    if (maxScroll <= 0) return;
    const factor = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1;
    const delta = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * factor;
    const next = Math.min(maxScroll, Math.max(0, el.scrollLeft + delta));
    if (next === el.scrollLeft) return;
    e.preventDefault();
    el.scrollLeft = next;
  }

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

  function closeStickersOnKey(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      pickerOpen = false;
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
    if (names.length === 1) return `${names[0]} печатает…`;
    if (names.length === 2) return `${names[0]} и ${names[1]} печатают…`;
    return `${names[0]} и ещё ${names.length - 1} печатают…`;
  });

  /** Is this peer typing right now (DM to me, or channel typing while
   * they sit in my channel)? Drives the three-dots badge on their
   * scope-strip tile; expiry is owned by the controller. */
  function isTypingPeer(p: { id: string; channel: string }): boolean {
    const now = Date.now();
    if (($typingPeers[`dm:${p.id}`] ?? 0) > now) return true;
    return p.channel === $session.channel && ($typingPeers[p.id] ?? 0) > now;
  }

  // --- Per-conversation drafts -------------------------------------------
  // Typed-but-unsent text belongs to the conversation it was typed in:
  // switching scope stashes it and restores the target scope's draft, so
  // a half-written channel message can never be sent into a DM by
  // accident. Persisted to localStorage (best-effort).
  const DRAFTS_KEY = 'lanvoice.chatDrafts.v1';
  let drafts: Record<string, string> = (() => {
    try {
      const raw = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? '{}') as Record<string, unknown>;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && v) out[k] = v;
      return out;
    } catch {
      return {};
    }
  })();
  function persistDrafts(): void {
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
    } catch {
      // Storage unavailable: drafts just don't survive a restart.
    }
  }
  const scopeKey = $derived(
    view === 'dm'
      ? target
        ? `dm:${target.clientId || target.id}`
        : null
      : view === 'channel'
        ? `ch:${$session.channel}`
        : null
  );
  let lastScopeKey: string | null = null;
  let scopeSeen = false;
  $effect(() => {
    const k = scopeKey;
    if (!k) return; // music view / no DM target: keep the text where it is
    if (!scopeSeen) {
      scopeSeen = true;
      lastScopeKey = k;
      const saved = drafts[k];
      if (saved) untrack(() => (text = saved));
      return;
    }
    if (k === lastScopeKey) return;
    untrack(() => {
      if (lastScopeKey) {
        if (text) drafts[lastScopeKey] = text;
        else delete drafts[lastScopeKey];
        persistDrafts();
      }
      lastScopeKey = k;
      text = drafts[k] ?? '';
    });
  });

  // --- Contextual, width-fitted composer placeholder ----------------------
  // The placeholder names the conversation («Сообщение в #Лобби…» /
  // «Личное сообщение · Анна…») but must never wrap onto a second line
  // (which would also inflate the empty textarea): candidates are tried
  // longest-first against the measured textarea width.
  $effect(() => {
    const el = input;
    if (!el) return;
    const measure = () => (inputW = el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  });
  const placeholder = $derived.by(() => {
    let full = 'Сообщение…';
    let short = 'Сообщение…';
    if (view === 'dm') {
      if (target) {
        full = `Личное сообщение · ${target.name}…`;
        short = `${target.name}…`;
      } else {
        full = 'Выберите человека в полосе выше…';
      }
    } else {
      full = `Сообщение в #${currentChannelName}…`;
      short = `#${currentChannelName}…`;
    }
    // ~7.6px per glyph at the composer's 15px font; conservative so the
    // chosen candidate always fits on one line at the measured width.
    const maxChars = Math.max(6, Math.floor(inputW / 7.6));
    if (full.length <= maxChars) return full;
    if (short.length <= maxChars) return short;
    return 'Сообщение…';
  });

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
    if (view === 'dm' && target) input?.focus();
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
    if ($peers[id] && id !== $session.meId) return id;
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
      // Live stream offers sit in the feed as the broadcaster's message,
      // timestamped when the broadcast started; they vanish from the feed
      // when the broadcast ends (or once we are watching). A peer sharing
      // screen AND camera gets ONE merged card (screen primary, camera
      // as `also`) instead of two duplicate messages.
      ...((): FeedEntry[] => {
        const byPeer = new Map<string, StreamOffer[]>();
        for (const o of $streamOffers) {
          const group = byPeer.get(o.peerId) ?? [];
          group.push(o);
          byPeer.set(o.peerId, group);
        }
        return [...byPeer.values()].map((group): FeedEntry => {
          const primary = group.find((o) => o.kind === 'screen') ?? group[0];
          const also = group.find((o) => o !== primary);
          return {
            kind: 'offer',
            key: `o:${primary.peerId}`,
            ts: Math.min(...group.map((o) => o.since)),
            item: primary,
            ...(also ? { also } : {})
          };
        });
      })()
    ];
    const sorted = entries.sort((a, b) => a.ts - b.ts);
    // Offers are pinned to the END of the feed (after every chat/file
    // entry, ordered among themselves by start time): a long-running
    // broadcast must stay reachable at the bottom instead of being
    // buried mid-history under unrelated new messages.
    return [
      ...sorted.filter((e) => e.kind !== 'offer'),
      ...sorted.filter((e) => e.kind === 'offer')
    ];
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

  // The feed filtered to the selected conversation scope. Stream
  // offers only ever come from the current channel, so they belong to
  // the channel view, never to a DM.
  const scopedFeed = $derived.by(() => {
    if (view === 'dm') {
      if (!target) return [];
      return feed.filter((e) =>
        e.kind === 'chat'
          ? dmMatches(e.item)
          : e.kind === 'file'
            ? transferDmMatches(e.item)
            : false
      );
    }
    return feed.filter((e) =>
      e.kind === 'offer'
        ? true
        : e.kind === 'chat'
          ? !e.item.direct &&
            (e.item.system || itemChannelOf(e.item.channel) === $session.channel)
          : !e.item.to && itemChannelOf(e.item.channel) === $session.channel
    );
  });

  const emptyText = $derived.by(() => {
    if (view === 'dm')
      return target
        ? 'Личных сообщений с этим человеком пока нет.'
        : 'Выберите человека в полосе выше, чтобы начать личное сообщение.';
    return 'В этом канале пока нет сообщений.';
  });

  // --- Unread badges per conversation -----------------------------------
  // Counted from feed entries arriving after this panel mounted (the
  // history present at mount is the read baseline). A message landing
  // in the conversation currently on screen never counts; opening a
  // conversation clears its counter.
  let dmUnread = $state<Record<string, number>>({});
  let channelUnread = $state<Record<string, number>>({});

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
    if (entry.kind === 'offer') return;
    if (entry.kind === 'chat') {
      const item = entry.item;
      if (item.system || isMine(item)) return;
      if (item.direct) {
        const key = item.clientId || `id:${item.from}`;
        if (view === 'dm' && target && peerKey(target) === key) return;
        dmUnread[key] = (dmUnread[key] ?? 0) + 1;
        return;
      }
      const ch = itemChannelOf(item.channel);
      if (view === 'channel' && ch === $session.channel) return;
      channelUnread[ch] = (channelUnread[ch] ?? 0) + 1;
      return;
    }
    const t = entry.item;
    if (t.direction === 'out') return;
    if (t.to) {
      const key = t.fromClientId || `id:${t.from}`;
      if (view === 'dm' && target && peerKey(target) === key) return;
      dmUnread[key] = (dmUnread[key] ?? 0) + 1;
      return;
    }
    const ch = itemChannelOf(t.channel);
    if (view === 'channel' && ch === $session.channel) return;
    channelUnread[ch] = (channelUnread[ch] ?? 0) + 1;
  }

  const seenEntryKeys = new Set<string>();
  let unreadBaselineDone = false;
  $effect(() => {
    const fresh = feed.filter((e) => !seenEntryKeys.has(e.key));
    for (const e of feed) seenEntryKeys.add(e.key);
    if (!unreadBaselineDone) {
      unreadBaselineDone = true;
      return;
    }
    for (const e of fresh) noteArrival(e);
  });

  // Opening a conversation marks it seen.
  $effect(() => {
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
        : e.kind === 'offer'
          ? `${e.item.name} ${e.item.chatLabel} ${e.also?.chatLabel ?? ''}`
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
      // Offers are pinned to the feed end by start time order, not by
      // day — a day separator before them would be misleading.
      const dayLabel =
        entry.kind !== 'offer' &&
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
    dmTarget.set(id);
    chatView.set('dm');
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

  /** Display text for a message in quotes/chips: sticker and image
   * messages carry no text of their own, so their label stands in. */
  function itemText(item: ChatItem): string {
    if (item.text) return item.text;
    if (item.sticker) return `Стикер «${item.sticker.name}»`;
    if (item.image) return 'Изображение';
    return '';
  }

  function startReply(item: ChatItem) {
    replyTo = item;
    // The composer must be in the same conversation as the quoted
    // message: a reply to a DM belongs in that DM (and a channel reply
    // never goes to a DM), so the view follows the quoted message.
    if (item.direct) {
      const otherClientId = isMine(item) ? item.toClientId : item.clientId;
      const currentId = otherClientId
        ? Object.values($peers).find((p) => p.clientId === otherClientId)?.id
        : undefined;
      dmTarget.set(currentId ?? (isMine(item) ? item.to : item.from));
      chatView.set('dm');
    } else {
      chatView.set('channel');
    }
    input?.focus();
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
    if (view === 'dm' && !target) return;
    e.preventDefault();
    for (const file of files) {
      await sendPastedImage(file, composerTarget);
    }
  }

  // Stick to the bottom only while the reader is already there; otherwise
  // count unseen messages and offer a jump button instead of yanking the
  // scroll position away from history being read. The button appears
  // whenever the reader is away from the bottom — with the counter when
  // new messages arrived below, plain ('К последним') otherwise.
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

  let shown = -1;
  $effect(() => {
    const count = scopedFeed.length;
    if (count === shown) return;
    const added = shown < 0 ? 0 : count - shown;
    const firstAdded = added > 0 && shown >= 0 ? scopedFeed[shown] : undefined;
    shown = count;
    // First message landing below a scrolled-up reader becomes the
    // 'Новые сообщения' divider until the reader catches up.
    if (!stick && firstAdded && !newFromKey) newFromKey = firstAdded.key;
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

  // Switching conversation starts at its end, not mid-history.
  $effect(() => {
    void view;
    void $dmTarget;
    stick = true;
    belowUnread = 0;
    newFromKey = null;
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
        if (overPanel && payload.paths.length > 0 && !(view === 'dm' && !target)) {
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

  async function submit(): Promise<void> {
    if (!text.trim()) return;
    const reply = replyTo
      ? { id: replyTo.id, from: replyTo.from, name: replyTo.name, text: itemText(replyTo) }
      : null;
    // Route by the quoted message, not the current composer mode: a
    // reply to a DM must stay in that DM even if the view switched
    // to another conversation in between. Plain sends follow the
    // selected scope.
    const ok =
      replyTo?.direct
        ? await sendDirect(
            replyTo.from === $session.meId ? replyTo.to : replyTo.from,
            text,
            reply
          )
        : replyTo
          ? await sendChat(text, reply)
          : composerTarget
            ? await sendDirect(composerTarget, text, reply)
            : await sendChat(text, reply);
    if (ok) {
      text = '';
      replyTo = null;
      if (scopeKey) {
        delete drafts[scopeKey];
        persistDrafts();
      }
    }
  }

  /** Send a sticker into the currently shown conversation (channel or the
   * selected DM). A pending reply rides along only when it belongs to the
   * same scope, mirroring how the composer routes plain sends. */
  async function sendSticker(sticker: StickerInfo): Promise<void> {
    const sameScope = replyTo
      ? replyTo.direct
        ? view === 'dm'
        : view !== 'dm'
      : false;
    const reply =
      replyTo && sameScope
        ? { id: replyTo.id, from: replyTo.from, name: replyTo.name, text: itemText(replyTo) }
        : null;
    const ok = await sendStickerMessage(sticker, composerTarget, reply);
    if (ok) {
      pickerOpen = false;
      if (reply) replyTo = null;
    }
  }
</script>

<svelte:window onpointerdown={closeStickersOutside} onkeydown={closeStickersOnKey} />

<div class="chat" bind:this={root}>
  <div class="scope-strip" bind:this={stripEl}>
    <div
      class="scope-tiles"
      class:fade-l={fadeLeft}
      class:fade-r={fadeRight}
      bind:this={tilesEl}
      role="tablist"
      aria-label="Выбор чата"
      onscroll={updateTileFades}
      onwheel={onTilesWheel}
    >
      <button
        class="scope-tile"
        role="tab"
        aria-selected={view === 'channel'}
        class:selected={view === 'channel'}
        title={`Чат канала «${currentChannelName}»`}
        onclick={() => selectView('channel')}
      >
        <span class="tile-ava chan">
          <Icon name="hash" size={16} />
          <span class="tile-name">{currentChannelName}</span>
          {#if channelUnreadCurrent > 0}<span class="scope-badge tile-badge">{badgeText(channelUnreadCurrent)}</span>{/if}
        </span>
      </button>
      {#each onlinePeers as p (p.id)}
        <button
          class="scope-tile"
          role="tab"
          aria-selected={view === 'dm' && !!target && p.id === target.id}
          class:selected={view === 'dm' && !!target && p.id === target.id}
          title={`Личное сообщение: ${p.name} · ${channelNameOf(p.channel)}`}
          onclick={() => pickDmPerson(p.id)}
        >
          <span class="tile-ava">
            <Avatar name={p.name} src={p.avatar} size={32} />
            <span class="tile-name">{p.name}</span>
            {#if isTypingPeer(p)}<span class="tile-tdots" aria-hidden="true"><i></i><i></i><i></i></span>{/if}
            {#if (dmUnread[peerKey(p)] ?? 0) > 0}<span class="scope-badge tile-badge">{badgeText(dmUnread[peerKey(p)])}</span>{/if}
          </span>
        </button>
      {:else}
        {#if !$session.hosting}
          <span class="dim small-text strip-empty">Никто не в сети</span>
        {/if}
      {/each}
    </div>
    <!-- Invite tile: pinned outside the scroller (between it and the
         search button) so the solo pill is never scrolled out of view
         in a narrow panel. Alone it expands into the labelled accent
         pill (class:solo); with people online it is a quiet user-plus
         tile. The host gets the InviteDialog; a participant copies
         their join link/address instead (see onInviteTile). -->
    <button
      class="scope-tile invite-tile"
      bind:this={inviteTileEl}
      title={inviteTileTitle}
      aria-label={inviteTileTitle}
      onclick={() => void onInviteTile()}
    >
      <span class="tile-ava invite" class:solo={inviteSolo}>
        <Icon name={!$session.hosting && inviteCopied ? 'check' : 'user-plus'} size={16} />
        <span class="invite-label" aria-hidden="true">{inviteLabel}</span>
      </span>
    </button>
    <button
      class="icon-btn small strip-search"
      class:active={showSearch}
      title="Поиск по чату и пользователям"
      onclick={() => (showSearch = !showSearch)}
    >
      <Icon name="search" size={14} />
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
    <div class="search-row" transition:slide={{ duration: ms(200), easing: cubicOut }}>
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
      <div class="search-users" transition:slide={{ duration: ms(200), easing: cubicOut }}>
        {#each userResults as u (u.id)}
          <button class="user-hit" onclick={() => pickUser(u.id)}>
            <Avatar name={u.name} src={u.avatar} size={27} />
            <span class="user-name">{u.name}</span>
            <span class="dim small-text">личное сообщение</span>
          </button>
        {/each}
      </div>
    {/if}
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

  {#if view === 'music' && musicEnabled}
    <MusicPanel />
  {:else}
  <div class="messages" bind:this={box} onscroll={onScroll}>
    {#each rows as entry (entry.key)}
      {#if entry.dayLabel}
        <div class="day-sep"><span>{entry.dayLabel}</span></div>
      {/if}
      {#if entry.key === newFromKey && !queryLower}
        <div class="new-sep"><span>Новые сообщения</span></div>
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
              title={dmId ? 'Личное сообщение' : ''}
              onclick={() => dmId && openDmWith(dmId)}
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
                  title={dmId ? 'Личное сообщение' : ''}
                  onclick={() => dmId && openDmWith(dmId)}
                  oncontextmenu={(e) => openMenu(e, entry.item.from, entry.item.clientId)}>{@render richText(isMine(entry.item) ? 'Вы' : entry.item.name)}</b
                >
                {#if entry.item.direct}
                  <span class="tag">
                    {isMine(entry.item)
                      ? `ЛС → ${entry.item.toName}`
                      : 'ЛС → вам'}
                  </span>
                {/if}
                <span class="dim" title={formatDay(entry.item.ts)}>{formatTime(entry.item.ts)}</span>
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
                      title={r.by.includes($settings.clientId) ? 'Убрать мою реакцию' : 'Добавить реакцию'}
                      onclick={() => sendReaction(entry.item.id, r.emoji)}
                      >{r.emoji}<span>{r.by.length}</span></button
                    >
                  {/each}
                </div>
              {/if}
            </div>
            <div class="msg-actions">
              <button
                class="msg-act"
                data-react-toggle
                title="Реакция"
                onclick={() => (reactFor = reactFor === entry.item.id ? null : entry.item.id)}
              >
                <Icon name="sticker" size={14} />
              </button>
              <button class="msg-act" title="Ответить" onclick={() => startReply(entry.item)}>
                <Icon name="reply" size={14} />
              </button>
              <button
                class="msg-act"
                class:copied={copiedId === entry.item.id}
                title={copiedId === entry.item.id ? 'Скопировано' : 'Копировать текст'}
                onclick={() => void copyMessage(entry.item)}
              >
                <Icon name={copiedId === entry.item.id ? 'check' : 'copy'} size={14} />
              </button>
            </div>
            {#if reactFor === entry.item.id}
              <div class="react-picker" role="menu" aria-label="Реакции">
                {#each REACTIONS as emoji (emoji)}
                  <button
                    title="Реакция"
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
      {:else if entry.kind === 'offer'}
        <div class="msg offer-msg">
          <span
            class="avatar-hit"
            role="presentation"
            title="Личное сообщение"
            onclick={() => openDmWith(entry.item.peerId)}
          >
            <Avatar name={entry.item.name} src={entry.item.avatar} size={34} />
          </span>
          <div class="body">
            <div class="meta">
              <b
                class="author"
                role="presentation"
                title="Личное сообщение"
                onclick={() => openDmWith(entry.item.peerId)}>{@render richText(entry.item.name)}</b
              >
              <span class="live-badge">
                <Icon name={entry.item.kind === 'cam' ? 'camera' : 'monitor'} size={11} />{entry.also
                  ? 'экран + камера'
                  : entry.item.kind === 'cam'
                    ? 'камера'
                    : 'экран'}
              </span>
              <span class="time-wrap">
                <span class="dim">{formatTime(entry.ts)}</span>
              </span>
            </div>
            <div class="text">
              {entry.also
                ? `показывает экран${entry.item.preset ? ` · ${entry.item.preset}` : ''} и включённую камеру — трансляции идут прямо сейчас`
                : entry.item.kind === 'cam'
                  ? 'включил камеру — трансляция идёт прямо сейчас'
                  : `показывает экран${entry.item.preset ? ` · ${entry.item.preset}` : ''} — трансляция идёт прямо сейчас`}
            </div>
            <div class="offer-btns">
              <button class="btn small primary offer-watch" onclick={() => watchOffer(entry.item)}>
                <Icon name="eye" size={14} />{entry.also
                  ? entry.item.kind === 'cam'
                    ? 'Смотреть камеру'
                    : 'Смотреть экран'
                  : 'Смотреть'}
              </button>
              {#if entry.also}
                <button class="btn small offer-watch" onclick={() => watchOffer(entry.also!)}>
                  <Icon name="eye" size={14} />Камера
                </button>
              {/if}
            </div>
          </div>
        </div>
      {:else}
        <FileCard transfer={entry.item} />
      {/if}
    {/each}
    {#if queryLower && visibleFeed.length === 0}
      <div class="dim system">Ничего не найдено</div>
    {:else if visibleFeed.length === 0}
      <div class="dim system">{emptyText}</div>
    {/if}
  </div>

  {#if !stick}
    <button
      class="jump"
      class:has-unread={belowUnread > 0}
      title="Перейти к последним сообщениям"
      out:fade={{ duration: ms(140) }}
      onclick={jumpToBottom}
    >
      <span>{belowUnread > 0 ? 'Новые сообщения' : 'К последним'}</span>
      {#if belowUnread > 0}
        {#key belowUnread}<span class="jump-count">{belowUnread}</span>{/key}
      {/if}
      <span class="jump-arrow" aria-hidden="true"><Icon name="chevron-down" size={14} /></span>
    </button>
  {/if}

  {#if replyTo}
    <div class="reply-chip" transition:slide={{ duration: ms(200), easing: cubicOut }}>
      <Icon name="reply" size={14} />
      <span class="reply-chip-text"><b>{replyTo.name}:</b> {itemText(replyTo)}</span>
      <button class="x" title="Отменить ответ" onclick={() => (replyTo = null)}>
        <Icon name="close" size={13} />
      </button>
    </div>
  {/if}

  {#if typingText}
    <div class="typing" role="status" transition:slide={{ duration: ms(200), easing: cubicOut }}>
      <span class="tdots" aria-hidden="true"><span></span><span></span><span></span></span>
      <span>{typingText}</span>
    </div>
  {/if}

  <div class="composer">
    <button
      class="icon-btn attach"
      title={view === 'dm' ? 'Отправить файлы личным сообщением' : 'Отправить файлы в канал'}
      disabled={view === 'dm' && !target}
      onclick={() => pickFilesFor(composerTarget)}
    >
      <Icon name="clip" />
    </button>
    <button
      bind:this={stickerToggleEl}
      class="icon-btn sticker-toggle"
      class:active={pickerOpen}
      title="Стикеры"
      disabled={view === 'dm' && !target}
      onclick={() => (pickerOpen = !pickerOpen)}
    >
      <Icon name="sticker" />
    </button>
    <textarea
      class="input"
      rows="1"
      {placeholder}
      disabled={view === 'dm' && !target}
      bind:this={input}
      bind:value={text}
      oninput={() => {
        if (text.trim()) sendTyping(composerTarget);
      }}
      onpaste={onPaste}
      onkeydown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          void submit();
        }
      }}
    ></textarea>
    <button
      class="icon-btn"
      class:send-ready={!!text.trim() && !(view === 'dm' && !target)}
      title="Отправить"
      disabled={!text.trim() || (view === 'dm' && !target)}
      onclick={() => void submit()}><Icon name="send" /></button
    >
  </div>
  {/if}

  {#if pickerOpen && view !== 'music'}
    <div bind:this={pickerEl}>
      <StickerPicker
        disabled={view === 'dm' && !target}
        onSend={(sticker) => void sendSticker(sticker)}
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
      <div>Отпустите, чтобы отправить файлы</div>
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
  }
  .scope-badge {
    min-width: 16px;
    height: 16px;
    padding: 0 4px;
    border-radius: 8px;
    background: var(--danger);
    color: #fff;
    font-size: 11px;
    font-weight: 700;
    line-height: 16px;
    text-align: center;
    flex: none;
  }
  /* Unified scope strip: channel tile first, then one compact avatar
     tile per online peer, invite plus tile last; the search button is
     pinned at the right end of the same row. Always visible; the
     selected tile carries the ring. */
  .scope-strip {
    position: relative;
    flex: none;
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 6px 10px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-elev);
  }
  /* "Copied" toast under the invite plus tile (last in the strip). It
     lives on the strip (not inside .scope-tiles, whose overflow would
     clip it): left is set inline from the tile's offsetLeft at click
     time, clamped to the strip's right edge. */
  .invite-toast {
    position: absolute;
    top: calc(100% + 6px);
    z-index: 30;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 7px 10px;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.35);
    color: var(--text);
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
    pointer-events: none;
    animation: lv-rise-in 0.18s var(--ease-out) backwards;
  }
  .invite-toast .toast-check {
    display: inline-flex;
    color: var(--ok);
  }
  .scope-tiles {
    display: flex;
    flex: 1;
    min-width: 0;
    gap: 9px;
    /* Room for the selected ring, which the horizontal scroller
       would otherwise clip — including at the left edge, where the
       first tile sits flush with the scroller. */
    padding: 5px 6px;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
  }
  .scope-tiles::-webkit-scrollbar {
    display: none;
  }
  /* Soft edge fade where tiles slide under the pinned invite/search
     buttons (right) or back in from the left: each side shows only
     while more content is hidden beyond it. */
  .scope-tiles.fade-r {
    -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 26px), transparent);
    mask-image: linear-gradient(to right, #000 calc(100% - 26px), transparent);
  }
  .scope-tiles.fade-l {
    -webkit-mask-image: linear-gradient(to right, transparent, #000 26px);
    mask-image: linear-gradient(to right, transparent, #000 26px);
  }
  .scope-tiles.fade-l.fade-r {
    -webkit-mask-image: linear-gradient(
      to right,
      transparent,
      #000 26px,
      #000 calc(100% - 26px),
      transparent
    );
    mask-image: linear-gradient(
      to right,
      transparent,
      #000 26px,
      #000 calc(100% - 26px),
      transparent
    );
  }
  .scope-tile {
    display: flex;
    flex-direction: column;
    align-items: center;
    flex: none;
    min-width: 32px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--text);
    cursor: pointer;
  }
  .tile-ava {
    position: relative;
    width: 32px;
    height: 32px;
    border-radius: 50%;
    display: grid;
    place-items: center;
    transition:
      box-shadow 0.15s ease,
      filter 0.12s ease;
  }
  /* Brightness instead of a scale-up: growing the tile on hover made
     the flush-left channel tile spill outside the scroller's clip. */
  .scope-tile:hover .tile-ava {
    filter: brightness(1.12);
  }
  /* Matches the 5px top padding inside .scope-tiles so the pinned
     invite tile lines up with the channel/peer tiles beside it. */
  .invite-tile {
    margin-top: 5px;
  }
  .tile-ava.invite {
    /* Flex (not the grid from .tile-ava): with the label collapsed to
       max-width 0 it still occupies a grid row and pushed the icon
       above centre; flex centres the icon on its own. */
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--bg-hover);
    border: 1px solid var(--border);
    color: var(--text-dim);
    /* Solo <-> crowd morph: background/border fade while the label
       span slides open (max-width + margin), so the pill grows and
       shrinks around the icon instead of snapping. */
    transition:
      box-shadow 0.15s ease,
      filter 0.12s ease,
      padding 0.28s var(--ease-out),
      background-color 0.25s ease,
      border-color 0.25s ease,
      color 0.25s ease;
  }
  .invite-label {
    max-width: 0;
    opacity: 0;
    overflow: hidden;
    white-space: nowrap;
    font-size: 13px;
    font-weight: 700;
    line-height: 1;
    transition:
      max-width 0.28s var(--ease-out),
      opacity 0.2s ease,
      margin-left 0.28s var(--ease-out);
  }
  /* Alone in the room: accent pill. The ring pulses twice when the
     class lands (joining an empty room / everyone else left), then
     rests; prefers-reduced-motion in theme.css freezes both effects. */
  .tile-ava.invite.solo {
    display: flex;
    align-items: center;
    justify-content: center;
    width: auto;
    min-width: 32px;
    padding: 0 13px 0 11px;
    border-radius: 999px;
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
    animation: lv-invite-pulse 1.1s ease-out 2;
  }
  .tile-ava.invite.solo .invite-label {
    max-width: 150px;
    opacity: 1;
    margin-left: 7px;
  }
  @keyframes lv-invite-pulse {
    0% {
      box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 55%, transparent);
    }
    100% {
      box-shadow: 0 0 0 12px transparent;
    }
  }
  .scope-tile:hover .tile-ava.invite {
    color: var(--accent);
    border-color: var(--accent);
  }
  /* Keep the solo pill's text readable on hover (accent on accent
     would vanish); the generic brightness lift above still applies. */
  .scope-tile:hover .tile-ava.invite.solo {
    color: var(--accent-text);
    border-color: var(--accent);
  }
  .scope-tile.selected .tile-ava {
    box-shadow:
      0 0 0 2px var(--bg-elev),
      0 0 0 4px var(--accent);
    /* The selected conversation opens into a labelled pill (avatar +
     * name), so the strip reads «# Лобби» / «Анна» without hover; the
     * round tiles of the others stay compact. */
    width: auto;
    height: 32px;
    padding: 0 11px 0 3px;
    border-radius: 999px;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .tile-name {
    display: none;
    font-size: 12.5px;
    font-weight: 700;
    white-space: nowrap;
    color: var(--text);
  }
  .scope-tile.selected .tile-name {
    display: block;
  }
  .scope-tile.selected .tile-ava.chan .tile-name {
    color: var(--accent-text);
  }
  .tile-tdots {
    position: absolute;
    bottom: -4px;
    right: -4px;
    z-index: 2;
    display: flex;
    gap: 2px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 3px 5px;
    pointer-events: none;
  }
  .tile-tdots i {
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: var(--accent);
    animation: typing-bounce 1.1s infinite ease-in-out;
  }
  .tile-tdots i:nth-child(2) {
    animation-delay: 0.15s;
  }
  .tile-tdots i:nth-child(3) {
    animation-delay: 0.3s;
  }
  .tile-ava.chan {
    border-radius: 10px;
    background: var(--bg-hover);
    border: 1px solid var(--border);
    color: var(--text-dim);
  }
  .scope-tile.selected .tile-ava.chan {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
  }
  .tile-badge {
    position: absolute;
    top: -2px;
    right: -2px;
    z-index: 1;
    min-width: 14px;
    height: 14px;
    padding: 0 3px;
    border: 2px solid var(--bg-elev);
    font-size: 10px;
    line-height: 10px;
  }
  .strip-empty {
    align-self: center;
    padding: 4px 0;
    white-space: nowrap;
  }
  .strip-search {
    flex: none;
    align-self: center;
    width: 28px;
    height: 28px;
  }
  .strip-search.active {
    background: var(--bg-hover);
    color: var(--accent);
  }
  .offer-msg {
    padding: 8px;
    border-radius: 8px;
    background: color-mix(in srgb, var(--accent) 8%, transparent);
  }
  .live-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--accent);
    color: var(--accent-text);
    font-size: 11px;
    font-weight: 700;
    line-height: 1.5;
  }
  .offer-watch {
    margin-top: 7px;
  }
  .offer-btns {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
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
  .search-row .icon-btn {
    width: 28px;
    height: 28px;
    flex: none;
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
    top: -52px;
    right: 2px;
    z-index: 7;
    display: flex;
    gap: 2px;
    background: var(--bg-elev);
    border: 1px solid var(--border);
    border-radius: 11px;
    padding: 4px;
    box-shadow: 0 10px 24px rgba(0, 0, 0, 0.4);
    animation: lv-menu-in 0.14s var(--ease-out) backwards;
  }
  .react-picker button {
    width: 32px;
    height: 32px;
    padding: 0;
    border: 0;
    border-radius: 8px;
    background: transparent;
    font-size: 18px;
    line-height: 1;
    cursor: pointer;
    transition: transform 0.12s var(--ease-out);
  }
  .react-picker button:hover {
    background: var(--bg-hover);
    transform: scale(1.18);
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
    padding: 2px 9px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--bg-input);
    color: var(--text);
    font-size: 12px;
    line-height: 1.4;
    cursor: pointer;
  }
  .react-chip:hover {
    border-color: var(--accent);
  }
  .react-chip.on {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 18%, transparent);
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
  .composer {
    display: flex;
    align-items: center;
    gap: 8px;
    /* Vertical padding 8px + 44px buttons = 61px with the border — the
       same total height as the channel chips footer on the left, so the
       two bottom dividers sit on one line in the single-line state. */
    padding: 8px 12px;
    border-top: 1px solid var(--border);
  }
  .composer .icon-btn {
    flex: none;
  }
  .composer textarea.input {
    resize: none;
    field-sizing: content;
    /* One line (line-height + .input vertical padding/border). This is
       the empty-field height; JS sets an explicit inline height as soon
       as there is text. */
    height: calc(1.45em + 18px + 2px);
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
  /* Jump-to-latest pill: frosted glass by default, accent-filled when
     new messages are waiting below. */
  .jump {
    position: absolute;
    right: 16px;
    bottom: 88px;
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
  .icon-btn.send-ready {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
    animation: lv-send-ready 0.36s var(--ease-spring);
  }
</style>
