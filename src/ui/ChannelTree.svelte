<script lang="ts">
  import {
    createChannel,
    deleteChannel,
    joinChannel,
    setVolume,
    updateSettings,
    watch
  } from '../core/controller';
  import { settings } from '../core/settings';
  import { channels, local, menu, peers, session } from '../core/state';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';

  let creating = $state(false);
  let newName = $state('');
  let editingSelf = $state(false);
  let selfDraft = $state('');
  let renameInput = $state<HTMLInputElement>();

  $effect(() => {
    if (editingSelf) renameInput?.focus();
  });
  let expanded = $state<string | null>(null);
  let copied = $state(false);
  let confirmId = $state<string | null>(null);

  const me = $derived({
    id: $session.meId,
    name: $session.meName,
    channel: $session.channel,
    muted: $local.muted || $local.deafened,
    deafened: $local.deafened,
    camera: $local.cam !== null,
    screen: $local.screen !== null,
    speaking: $local.speaking,
    avatar: $settings.avatar,
    about: $settings.about,
    color: $settings.color,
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
            color: p.color,
            admin: p.admin,
            serverMuted: p.serverMuted,
            localMuted: p.localMuted
          }))
      ]
    }))
  );

  function submit() {
    createChannel(newName);
    newName = '';
    creating = false;
  }

  function startRename() {
    selfDraft = $session.meName;
    editingSelf = true;
  }

  async function commitRename() {
    const clean = selfDraft.trim().slice(0, 32);
    editingSelf = false;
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

  async function copyAddr() {
    try {
      await navigator.clipboard.writeText($session.shareAddr);
      copied = true;
      setTimeout(() => (copied = false), 1500);
    } catch {
      return;
    }
  }
</script>

<div class="tree">
  {#if $session.shareAddr}
    <button class="addr" onclick={copyAddr} title="Скопировать адрес">
      <span class="dim">{$session.serverName || 'Адрес комнаты'}</span>
      <span class="value">{copied ? 'Скопировано' : $session.shareAddr}<Icon name="copy" size={14} /></span>
    </button>
  {/if}

  <div class="list">
    {#each groups as ch (ch.id)}
      <div class="channel" class:current={ch.id === $session.channel}>
        <div class="ch-row">
          <button class="ch-head" ondblclick={() => joinChannel(ch.id)} onclick={() => joinChannel(ch.id)}>
            <Icon name="hash" size={15} />
            <span class="ch-name">{ch.name}</span>
            <span class="dim count">{ch.members.length || ''}</span>
          </button>
          {#if canDelete(ch.id, ch.owner)}
            {#if confirmId === ch.id}
              <span class="confirm">
                <button class="mini danger" title="Удалить канал" onclick={() => remove(ch.id)}>
                  <Icon name="check" size={13} />
                </button>
                <button class="mini" title="Отмена" onclick={() => (confirmId = null)}>
                  <Icon name="close" size={13} />
                </button>
              </span>
            {:else}
              <button class="mini del" title="Удалить канал" onclick={() => (confirmId = ch.id)}>
                <Icon name="trash" size={13} />
              </button>
            {/if}
          {/if}
        </div>
        {#each ch.members as m (m.id)}
          <div class="member" class:speaking={m.speaking}>
            <div class="m-row-wrap">
              <button
                class="m-row"
                onclick={() => !m.isMe && (expanded = expanded === m.id ? null : m.id)}
                oncontextmenu={(e) => openMenu(e, m.id, m.isMe)}
              >
                <Avatar name={m.name} src={m.avatar} color={m.color} size={24} speaking={m.speaking} />
                <span class="name">{m.name}{m.isMe ? ' (вы)' : ''}</span>
                <span class="badges">
                  {#if m.admin}<span class="crown" title="Администратор"><Icon name="crown" size={14} /></span>{/if}
                  {#if m.screen}<Icon name="monitor" size={14} />{/if}
                  {#if m.camera}<Icon name="camera" size={14} />{/if}
                  {#if m.localMuted}<Icon name="volume-off" size={14} />{/if}
                  {#if m.deafened}<Icon name="headphones-off" size={14} />{:else if m.serverMuted}<span class="forced" title="Замучен администратором"><Icon name="mic-off" size={14} /></span>{:else if m.muted}<Icon name="mic-off" size={14} />{/if}
                </span>
              </button>
              {#if m.isMe}
                <button class="mini edit" title="Переименовать себя" onclick={startRename}>
                  <Icon name="pencil" size={13} />
                </button>
              {/if}
            </div>
            {#if m.isMe && editingSelf}
              <div class="rename">
                <input
                  class="input"
                  bind:this={renameInput}
                  bind:value={selfDraft}
                  maxlength="32"
                  onkeydown={(e) => {
                    if (e.key === 'Enter') void commitRename();
                    if (e.key === 'Escape') editingSelf = false;
                  }}
                />
                <button class="btn small primary" onclick={() => void commitRename()}>OK</button>
                <button class="mini" title="Отмена" onclick={() => (editingSelf = false)}>
                  <Icon name="close" size={13} />
                </button>
              </div>
            {/if}
            {#if expanded === m.id && !m.isMe}
              <div class="controls">
                {#if m.about}<div class="about dim">{m.about}</div>{/if}
                <label>
                  <span class="dim">Громкость {Math.round(m.volume * 100)}%</span>
                  <input
                    type="range"
                    min="0"
                    max="2"
                    step="0.05"
                    value={m.volume}
                    oninput={(e) => setVolume(m.id, Number(e.currentTarget.value))}
                  />
                </label>
                {#if m.screen && m.channel === $session.channel}
                  <button class="btn small" onclick={() => watch(m.id, !m.watching)}>
                    <Icon name="eye" size={14} />
                    {m.watching ? 'Не смотреть экран' : 'Смотреть экран'}
                  </button>
                {/if}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/each}
  </div>

  <div class="footer">
    {#if creating}
      <input
        class="input"
        placeholder="Название канала"
        bind:value={newName}
        maxlength="32"
        onkeydown={(e) => {
          if (e.key === 'Enter') submit();
          if (e.key === 'Escape') creating = false;
        }}
      />
    {:else}
      <button class="btn small" onclick={() => (creating = true)}><Icon name="plus" size={14} />Канал</button>
    {/if}
  </div>
</div>

<style>
  .tree {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: 100%;
  }
  .addr {
    margin: 12px;
    padding: 10px 12px;
    text-align: left;
    background: var(--bg-input);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 2px;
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
  .list {
    flex: 1;
    overflow-y: auto;
    padding: 4px 8px;
  }
  .channel {
    margin-bottom: 6px;
  }
  .ch-row {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .ch-head {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px;
    border: 0;
    background: transparent;
    border-radius: 8px;
    cursor: pointer;
    text-align: left;
  }
  .ch-head:hover {
    background: var(--bg-hover);
  }
  .channel.current .ch-head {
    color: var(--accent);
    font-weight: 600;
  }
  .ch-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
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
  .mini.danger {
    background: var(--danger);
    border-color: var(--danger);
    color: #fff;
  }
  .confirm {
    display: flex;
    gap: 4px;
  }
  .del {
    opacity: 0;
  }
  .ch-row:hover .del {
    opacity: 1;
  }
  .count {
    margin-left: auto;
  }
  .m-row-wrap {
    display: flex;
    align-items: center;
    gap: 2px;
    padding-right: 6px;
  }
  .m-row-wrap .mini {
    opacity: 0;
  }
  .member:hover .m-row-wrap .mini,
  .m-row-wrap .mini:focus-visible {
    opacity: 1;
  }
  .rename {
    display: flex;
    align-items: center;
    gap: 6px;
    margin: 2px 8px 6px 18px;
  }
  .rename .input {
    flex: 1;
    min-width: 0;
  }
  .m-row {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 8px 5px 18px;
    border: 0;
    background: transparent;
    border-radius: 8px;
    cursor: pointer;
    text-align: left;
  }
  .m-row:hover {
    background: var(--bg-hover);
  }
  .crown {
    color: var(--accent);
    display: inline-flex;
  }
  .forced {
    color: var(--danger);
    display: inline-flex;
  }
  .about {
    font-size: 12px;
    word-break: break-word;
  }
  .name {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .badges {
    display: flex;
    gap: 6px;
    color: var(--text-dim);
  }
  .controls {
    margin: 0 8px 6px 18px;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    background: var(--bg-input);
    border-radius: 8px;
  }
  .controls label {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .footer {
    padding: 10px 12px;
    border-top: 1px solid var(--border);
  }
</style>
