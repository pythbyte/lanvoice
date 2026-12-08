<script lang="ts">
  import {
    createChannel,
    deleteChannel,
    joinChannel,
    mentionUser,
    updateSettings
  } from '../core/controller';
  import { settings } from '../core/settings';
  import { tick } from 'svelte';
  import { hostInvite } from '../core/signaling';
  import { channels, local, LONG_SERVER_NAME_CHARS, menu, peerStats, peers, session } from '../core/state';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';
  import InviteDialog from './InviteDialog.svelte';
  import { flip } from 'svelte/animate';

  // Left-click on the own participant card opens the profile settings
  // (Settings always opens on its Профиль tab).
  let { onprofile }: { onprofile?: () => void } = $props();
  import { cubicOut } from 'svelte/easing';
  import { fade, fly } from 'svelte/transition';
  import { leave, ms } from './motion';

  // Left sidebar layout:
  //  - top: compact server address bar, then big participant cards for the
  //    CURRENT channel only (avatar 44px, name + status icons, second line
  //    with ping/about);
  //  - bottom footer ("channel zone"): channel chips for switching (with
  //    member counts and a speaking indicator), an inline create form and
  //    an inline delete confirmation — all in the same strip.

  let creating = $state(false);
  let newName = $state('');
  let createInput = $state<HTMLInputElement>();
  let editingSelf = $state(false);
  let selfDraft = $state('');
  let renameInput = $state<HTMLInputElement>();
  let pencilEl = $state<HTMLElement>();
  let copied = $state(false);
  let showP2p = $state(false);
  let confirmId = $state<string | null>(null);
  let chipsEl = $state<HTMLDivElement>();

  $effect(() => {
    if (editingSelf) renameInput?.focus();
  });
  $effect(() => {
    if (creating) createInput?.focus();
  });

  const me = $derived({
    id: $session.meId,
    clientId: $settings.clientId,
    name: $session.meName,
    channel: $session.channel,
    muted: $local.muted || $local.deafened,
    deafened: $local.deafened,
    camera: $local.cam !== null,
    screen: $local.screen !== null,
    speaking: $local.speaking,
    avatar: $settings.avatar,
    about: $settings.about,
    admin: $session.admin,
    serverMuted: $session.serverMuted,
    localMuted: false
  });

  const groups = $derived(
    $channels.map((c) => ({
      ...c,
      members: [
        ...(me.channel === c.id ? [{ ...me, isMe: true, volume: 1, watching: false }] : []),
        ...Object.values($peers)
          .filter((p) => p.channel === c.id)
          .map((p) => ({
            id: p.id,
            clientId: p.clientId,
            name: p.name,
            channel: p.channel,
            muted: p.state.muted,
            deafened: p.state.deafened,
            camera: p.state.camera,
            screen: p.state.screen,
            speaking: p.speaking,
            isMe: false,
            volume: p.volume,
            watching: p.watching,
            avatar: p.avatar,
            about: p.about,
            admin: p.admin,
            serverMuted: p.serverMuted,
            localMuted: p.localMuted
          }))
      ]
    }))
  );

  const current = $derived(groups.find((c) => c.id === $session.channel) ?? groups[0]);
  const confirmChannel = $derived(groups.find((c) => c.id === confirmId));

  function pingClass(ms: number | null): string {
    if (ms === null) return '';
    if (ms > 150) return 'bad';
    if (ms > 80) return 'warn';
    return 'ok';
  }

  function submit() {
    if (!newName.trim()) return;
    createChannel(newName);
    newName = '';
    creating = false;
  }

  function startRename() {
    selfDraft = $session.meName;
    editingSelf = true;
  }

  /** Close the rename row and give the pencil its focus back. The pencil
   * is only visible on card hover/focus and unmounts while editing, so
   * without this a cancel (mouse now over the collapsed row area, focus
   * lost with the input) made it vanish until the next hover. */
  async function cancelRename() {
    editingSelf = false;
    await tick();
    pencilEl?.focus({ preventScroll: true });
  }

  async function commitRename() {
    const clean = selfDraft.trim().slice(0, 32);
    editingSelf = false;
    await tick();
    pencilEl?.focus({ preventScroll: true });
    if (clean && clean !== $session.meName) {
      // updateSettings pushes the new profile to the server immediately.
      await updateSettings({ name: clean });
    }
  }

  function canDelete(id: string, owner: string): boolean {
    return id !== 'lobby' && ($session.admin || owner === $session.meId);
  }

  function remove(id: string) {
    confirmId = null;
    deleteChannel(id);
  }

  function openMenu(e: MouseEvent, id: string, isMe: boolean) {
    e.preventDefault();
    if (!isMe) menu.set({ id, x: e.clientX, y: e.clientY });
  }

  /** A plain vertical mouse wheel does not scroll a horizontal-only
   * container in WebView2/Chromium — translate it to scrollLeft when
   * the chips actually overflow, and leave the event alone at the edges
   * (or when everything fits) so normal scroll chaining still works. */
  function onChipsWheel(e: WheelEvent): void {
    const el = chipsEl;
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

  /** What the server block shows under the server name: the active room
   * code when one is open (the host's published code from `hostInvite`, or
   * the code a P2P guest joined by), otherwise the shareable address for
   * the host, or the address a direct guest joined by. Closing the code
   * (or losing the signaling connection) clears `hostInvite.code` and the
   * block falls back to the address on its own. */
  const serverBlockValue = $derived(
    $hostInvite?.code ||
      $session.inviteCode ||
      ($session.hosting
        ? $session.shareAddr
        : $session.addr && $session.addr !== 'p2p'
          ? $session.addr
          : '')
  );
  const serverBlockIsCode = $derived(!!($hostInvite?.code || $session.inviteCode));

  async function copyValue(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch {
      return;
    }
  }
</script>

<div class="tree">
  {#if serverBlockValue}
    <div class="server-block">
      {#if $session.serverName.length <= LONG_SERVER_NAME_CHARS}
        <div class="server-name" title={$session.serverName || undefined}>
          {$session.serverName || 'LanVoice'}
        </div>
      {/if}
      <button
        class="addr"
        onclick={() => copyValue(serverBlockValue)}
        title={serverBlockIsCode ? 'Скопировать код приглашения' : 'Скопировать адрес'}
      >
        <span class="value">{copied ? 'Скопировано' : serverBlockValue}<Icon name="copy" size={14} /></span>
      </button>
      {#if $session.hosting}
        <button class="btn small p2p-btn" onclick={() => (showP2p = true)}>
          <Icon name="send" size={16} />Пригласить друга
        </button>
      {/if}
    </div>
  {/if}

  <div class="section-head">
    <span class="ch-title">
      <Icon name="hash" size={15} />{current?.name ?? ''}
    </span>
    <span class="dim count">{current?.members.length ?? 0}</span>
  </div>

  <div class="list">
    {#each current?.members ?? [] as m (m.id)}
      {@const ping = m.isMe ? null : ($peerStats[m.id]?.rttMs ?? null)}
      <div
        class="member-card"
        class:speaking={m.speaking}
        animate:flip={{ duration: ms(280), easing: cubicOut }}
        out:leave={{ duration: 180 }}
      >
        <button
          class="m-card"
          title={m.isMe
            ? m.about
              ? `${m.about} · Настройки профиля`
              : 'Настройки профиля'
            : `Упомянуть в чате${m.about ? ` · ${m.about}` : ''}`}
          onclick={() => (m.isMe ? onprofile?.() : mentionUser(m.name))}
          oncontextmenu={(e) => openMenu(e, m.id, m.isMe)}
        >
          <Avatar name={m.name} src={m.avatar} size={44} speaking={m.speaking} />
          <span class="m-text">
            <span class="m-name-row">
              <span class="name">{m.name}</span>
              {#if m.isMe && !editingSelf}
                <span
                  class="edit"
                  bind:this={pencilEl}
                  role="button"
                  tabindex="0"
                  title="Переименовать себя"
                  aria-label="Переименовать себя"
                  onclick={(e) => {
                    e.stopPropagation();
                    startRename();
                  }}
                  onkeydown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      e.stopPropagation();
                      startRename();
                    }
                  }}
                >
                  <Icon name="pencil" size={12} />
                </span>
              {/if}
              <span class="badges">
                {#if m.admin}<span class="host-badge" title="Администратор">ХОСТ</span>{/if}
                {#if m.screen}<Icon name="monitor" size={16} />{/if}
                {#if m.camera}<Icon name="camera" size={16} />{/if}
                {#if m.localMuted}<Icon name="volume-off" size={16} />{/if}
                {#if m.deafened}<Icon name="headphones-off" size={16} />{:else if m.serverMuted}<span class="forced" title="Замучен администратором"><Icon name="mic-off" size={16} /></span>{:else if m.muted}<Icon name="mic-off" size={16} />{/if}
              </span>
            </span>
            <span class="m-meta">
              {#if !m.isMe && ping !== null}
                <span class="ping {pingClass(ping)}" title="Пинг до участника">
                  <span class="dot"></span>{Math.round(ping)} мс
                </span>
              {/if}
              {#if m.about}
                <span class="about">{m.about}</span>
              {/if}
            </span>
          </span>
        </button>
        {#if m.isMe && editingSelf}
          <div class="rename">
            <input
              class="input"
              bind:this={renameInput}
              bind:value={selfDraft}
              maxlength="32"
              onkeydown={(e) => {
                if (e.key === 'Enter') void commitRename();
                if (e.key === 'Escape') void cancelRename();
              }}
            />
            <button class="btn small primary" onclick={() => void commitRename()}>OK</button>
            <button class="mini" title="Отмена" onclick={() => void cancelRename()}>
              <Icon name="close" size={13} />
            </button>
          </div>
        {/if}
      </div>
    {/each}

    {#if (current?.members.length ?? 0) === 1}
      <div class="empty-hint dim small-text" transition:fade={{ duration: ms(220) }}>
        Здесь пока никого нет. Поделитесь адресом комнаты (кнопка сверху) с друзьями.
      </div>
    {/if}
  </div>

  <div class="footer">
    {#if confirmId && confirmChannel}
      <div class="confirm-strip" in:fly={{ y: 10, duration: ms(220), easing: cubicOut }}>
        <span class="confirm-text">
          Удалить «{confirmChannel.name}»?
          <span class="dim">Участники перейдут в «Лобби».</span>
        </span>
        <span class="confirm-actions">
          <button class="btn small danger-btn" onclick={() => remove(confirmChannel.id)}>
            Удалить
          </button>
          <button class="btn small" onclick={() => (confirmId = null)}>Отмена</button>
        </span>
      </div>
    {:else if creating}
      <div class="create-row" in:fly={{ y: 10, duration: ms(220), easing: cubicOut }}>
        <input
          class="input"
          placeholder="Название канала"
          bind:this={createInput}
          bind:value={newName}
          maxlength="32"
          onkeydown={(e) => {
            if (e.key === 'Enter') submit();
            if (e.key === 'Escape') creating = false;
          }}
        />
        <button class="btn small primary" disabled={!newName.trim()} onclick={submit}>OK</button>
        <button class="mini" title="Отмена" onclick={() => (creating = false)}>
          <Icon name="close" size={13} />
        </button>
      </div>
    {:else}
      <div
        class="chips"
        bind:this={chipsEl}
        onwheel={onChipsWheel}
        in:fly={{ y: 10, duration: ms(220), easing: cubicOut }}
      >
        {#each groups as ch (ch.id)}
          <span class="chip-wrap">
            <button
              class="chip"
              class:current={ch.id === $session.channel}
              class:speaking={ch.members.some((mm) => mm.speaking)}
              aria-current={ch.id === $session.channel ? 'true' : undefined}
              title={`${ch.name} — ${ch.members.length} уч.`}
              onclick={() => joinChannel(ch.id)}
            >
              <Icon name="hash" size={13} />
              <span class="chip-name">{ch.name}</span>
              <span class="chip-count">{ch.members.length || ''}</span>
              {#if ch.members.some((mm) => mm.speaking)}
                <span class="speaking-dot"></span>
              {/if}
            </button>
            {#if canDelete(ch.id, ch.owner)}
              <button
                class="chip-del"
                title="Удалить канал"
                aria-label={`Удалить канал ${ch.name}`}
                onclick={() => (confirmId = ch.id)}
              >
                <Icon name="close" size={11} />
              </button>
            {/if}
          </span>
        {/each}
        <button class="chip add" title="Создать канал" aria-label="Создать канал" onclick={() => (creating = true)}>
          <Icon name="plus" size={14} />
        </button>
      </div>
    {/if}
  </div>
</div>

{#if showP2p}
  <InviteDialog onclose={() => (showP2p = false)} />
{/if}

<style>
  .tree {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: 100%;
  }
  .small-text {
    font-size: 12px;
  }

  /* --- server name + address card: one wrapper owns all outer spacing
     (12px from both sidebar edges, 14px above the name, 12px below the
     block, 8px between rows) so every row aligns exactly. --- */
  .server-block {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 14px 12px 12px;
  }
  .server-name {
    text-align: center;
    font-size: 17px;
    font-weight: 700;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .addr {
    padding: 10px 12px;
    text-align: left;
    background: var(--bg-input);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 2px;
    color: var(--text);
  }
  .p2p-btn {
    align-self: flex-start;
  }
  .addr .value {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-weight: 600;
    overflow-wrap: anywhere;
    text-align: left;
  }

  /* --- current channel header --- */
  .section-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 14px 4px;
    /* Divider between the server/P2P block above and the channel header. */
    border-top: 1px solid var(--border);
  }
  .ch-title {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 15px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .count {
    margin-left: auto;
    font-size: 12px;
  }

  /* --- participant cards --- */
  .list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    /* Never a horizontal bar here: any fractional overflow (speaking
       ring shadow, delete badges) must not spawn a grey scrollbar. */
    overflow-x: hidden;
    padding: 6px 10px 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .member-card {
    position: relative;
    border: 1px solid transparent;
    border-radius: 12px;
  }
  .member-card.speaking {
    background: color-mix(in srgb, var(--accent) 10%, transparent);
    border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  }
  .m-card {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border: 0;
    background: transparent;
    border-radius: 12px;
    cursor: pointer;
    text-align: left;
    color: var(--text);
  }
  .m-card:hover {
    background: var(--bg-hover);
  }
  .member-card.speaking .m-card:hover {
    background: color-mix(in srgb, var(--accent) 16%, transparent);
  }
  .m-text {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .m-name-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .name {
    /* Shrinkable but natural width: the rename pencil sits right after
       the name, badges are pushed to the far right below. */
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 15px;
    font-weight: 600;
  }
  .badges {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
    color: var(--text-dim);
    flex: none;
  }
  .host-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--accent);
    color: #fff;
    font-size: 9px;
    font-weight: 700;
    line-height: 1.4;
    letter-spacing: 0.06em;
    flex: none;
  }
  .forced {
    color: var(--danger);
    display: inline-flex;
  }
  .m-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 16px;
    font-size: 12px;
  }
  .ping {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex: none;
    font-variant-numeric: tabular-nums;
  }
  .ping .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
  }
  .ping.ok {
    color: var(--ok);
  }
  .ping.warn {
    color: var(--accent);
  }
  .ping.bad {
    color: var(--danger);
  }
  .about {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text-dim);
  }
  .mini {
    flex: none;
    display: grid;
    place-items: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: 1px solid var(--border);
    background: var(--bg-hover);
    border-radius: 6px;
    cursor: pointer;
    color: var(--text-dim);
  }
  .mini:hover {
    color: var(--text);
    border-color: var(--accent);
  }
  /* Rename pencil in flow immediately right of the own name (before
     the badges); rendered only while the rename input is closed. */
  .member-card .edit {
    flex: none;
    display: inline-grid;
    place-items: center;
    width: 20px;
    height: 20px;
    border: 1px solid var(--border);
    border-radius: 50%;
    background: var(--bg-hover);
    color: var(--text-dim);
    cursor: pointer;
    opacity: 0;
  }
  .member-card .edit:hover {
    color: var(--text);
    border-color: var(--accent);
  }
  .member-card:hover .edit,
  .member-card .edit:focus {
    opacity: 1;
  }
  .rename {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 2px 10px 8px 12px;
  }
  .rename .input {
    flex: 1;
    min-width: 0;
    /* Compact like the neighbouring .btn.small/.mini controls instead of
       the global .input padding (9px) which towered over them. */
    height: 28px;
    padding: 4px 10px;
    font-size: 13px;
    line-height: 18px;
  }
  .empty-hint {
    padding: 10px 12px;
    line-height: 1.45;
  }

  /* --- channel zone (footer) --- */
  .footer {
    flex: none;
    padding: 10px 12px;
    border-top: 1px solid var(--border);
  }
  .chips {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    /* Room for the chip delete badges that stick out past the chip. */
    padding: 6px 6px 2px 2px;
    /* No visible scrollbar — it flashed grey whenever switching channels
       scrolled the active chip into view. Wheel/shift-wheel still scroll. */
    scrollbar-width: none;
  }
  .chips::-webkit-scrollbar {
    display: none;
  }
  .chip-wrap {
    position: relative;
    flex: none;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    /* Fixed 32px: with the chips row padding (6+2) and footer padding
       (10+10) plus borders this totals 61px, matching the chat composer
       height so both bottom dividers align. */
    height: 32px;
    padding: 6px 10px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--bg-input);
    color: var(--text);
    font-size: 13px;
    white-space: nowrap;
    cursor: pointer;
  }
  .chip:hover {
    border-color: var(--accent);
  }
  .chip.current {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-text);
    font-weight: 600;
  }
  .chip.speaking:not(.current) {
    border-color: var(--accent);
  }
  .chip.add {
    color: var(--text-dim);
    padding: 6px 8px;
  }
  .chip.add:hover {
    color: var(--accent);
  }
  .chip-name {
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 120px;
  }
  .chip-count {
    font-size: 11px;
    opacity: 0.75;
    font-variant-numeric: tabular-nums;
  }
  .speaking-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--speaking);
    flex: none;
  }
  .chip.current .speaking-dot {
    background: var(--accent-text);
  }
  .chip-del {
    position: absolute;
    top: -5px;
    right: -5px;
    width: 16px;
    height: 16px;
    display: grid;
    place-items: center;
    padding: 0;
    border: 1px solid var(--border);
    border-radius: 50%;
    background: var(--bg-elev);
    color: var(--danger);
    cursor: pointer;
    opacity: 0;
    z-index: 2;
  }
  .chip-wrap:hover .chip-del,
  .chip-wrap:focus-within .chip-del {
    opacity: 1;
  }
  .create-row {
    display: flex;
    align-items: center;
    gap: 6px;
    /* Same 40px as the chips row (32px chips + 6/2 padding) so the
       footer — and its top divider — does not shift when the create
       input replaces the chips. */
    height: 40px;
  }
  .create-row .input {
    flex: 1;
    min-width: 0;
    /* 28px like .btn.small next to it; the row itself stays 40px (see
       .create-row) so the footer divider still doesn't shift. */
    height: 28px;
    padding: 4px 10px;
    font-size: 13px;
    line-height: 18px;
  }
  .confirm-strip {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .confirm-text {
    font-size: 13px;
    line-height: 1.4;
  }
  .confirm-actions {
    display: flex;
    gap: 8px;
  }
  .danger-btn {
    background: var(--danger);
    border-color: var(--danger);
    color: #fff;
  }
  .list {
    position: relative;
  }
  .badges > :global(*) {
    animation: lv-badge-pop 0.32s var(--ease-spring) backwards;
  }
  .speaking-dot {
    animation: lv-dot-pulse 1.3s ease-in-out infinite;
  }
  .chip {
    transition:
      background-color 0.2s ease,
      border-color 0.2s ease,
      color 0.2s ease,
      transform 0.16s var(--ease-out),
      box-shadow 0.2s ease;
  }
  .chip:hover:not(.current) {
    transform: translateY(-1px);
  }
  .chip:active {
    transform: scale(0.95);
  }
  .chip.current {
    box-shadow: 0 2px 10px color-mix(in srgb, var(--accent) 35%, transparent);
  }
  .ping .dot {
    transition: background-color 0.3s ease;
  }
</style>
