<script lang="ts">
  import { changeRoomIcon, createChannel, deleteChannel, joinChannel, openDmWith } from '../core/controller';
  import { hostInvite } from '../core/signaling';
  import { channels, chatView, dmTarget, LONG_SERVER_NAME_CHARS, menu, peerStats, peers, session } from '../core/state';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';
  import RoomIconPicker from './RoomIconPicker.svelte';
  import RoomMark from './RoomMark.svelte';
  import { tr } from '../core/i18n';

  let { dmUnread, channelUnread, onchats, onselect }: {
    dmUnread: Record<string, number>;
    channelUnread: Record<string, number>;
    onchats: () => void;
    onselect: () => void;
  } = $props();

  let creating = $state(false);
  let newName = $state('');
  let createInput = $state<HTMLInputElement>();
  let copied = $state(false);
  let confirmId = $state<string | null>(null);

  $effect(() => {
    if (creating) createInput?.focus();
  });

  const online = $derived(Object.values($peers).filter((p) => p.id !== $session.meId));
  const confirmChannel = $derived($channels.find((c) => c.id === confirmId));
  const unread = $derived(Object.values(dmUnread).reduce((sum, n) => sum + n, 0));

  function selectChannel(id: string) {
    if ($session.channel !== id) joinChannel(id);
    chatView.set('channel');
    onselect();
  }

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

  function canDelete(id: string, owner: string): boolean {
    return id !== 'lobby' && ($session.admin || owner === $session.meId);
  }

  function remove(id: string) {
    confirmId = null;
    deleteChannel(id);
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
  // A name longer than the sidebar block can hold moves up to the title
  // bar (TitleBar's longServerName) — hide it here so it is not shown
  // truncated in both places; the address/code below stays.
  const showServerName = $derived($session.serverName.length <= LONG_SERVER_NAME_CHARS);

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
  <div class="server">
    {#if $session.hosting && $session.admin}
      <RoomIconPicker compact icon={$session.roomIcon} onchange={changeRoomIcon} disabled={$session.status !== 'online'} />
    {:else}
      <RoomMark icon={$session.roomIcon} />
    {/if}
    <div class="info">
      {#if showServerName}
        <strong title={$session.serverName}>{$session.serverName || 'LanVoice'}</strong>
      {/if}
      {#if serverBlockValue}
        <button class="address" class:prominent={!showServerName} onclick={() => copyValue(serverBlockValue)}
          title={serverBlockIsCode ? $tr('Скопировать код приглашения') : $tr('Скопировать адрес')}>
          <span>{copied ? $tr('Скопировано') : serverBlockValue}</span>
          <Icon name={copied ? 'check' : 'copy'} size={showServerName ? 13 : 16} />
        </button>
      {:else}
        <small>{$tr('Локальная комната')}</small>
      {/if}
    </div>
  </div>
  <div class="heading">
    {$tr('Голосовые каналы')}
    <button class="mini" title={$tr('Создать канал')} onclick={() => { confirmId = null; creating = !creating; }}>
      <Icon name="plus" size={17} />
    </button>
  </div>
  {#if creating}
    <form onsubmit={(e) => { e.preventDefault(); submit(); }}>
      <input class="input" placeholder={$tr('Название канала')} bind:this={createInput} bind:value={newName}
        maxlength="32" onkeydown={(e) => { if (e.key === 'Escape') creating = false; }} />
      <button class="mini" disabled={!newName.trim()} title={$tr('Создать')}><Icon name="check" /></button>
      <button class="mini" type="button" title={$tr('Отмена')} onclick={() => (creating = false)}><Icon name="close" size={15} /></button>
    </form>
  {:else if confirmChannel}
    <div class="confirm">
      <div>{$tr('Удалить «{name}»? Участники перейдут в «Лобби».', { name: $tr(confirmChannel.name) })}</div>
      <button class="btn small" onclick={() => remove(confirmChannel.id)}>{$tr('Удалить')}</button>
      <button class="btn small" onclick={() => (confirmId = null)}>{$tr('Отмена')}</button>
    </div>
  {/if}
  <div class="list">
    {#each $channels as ch (ch.id)}
      {@const current = ch.id === $session.channel}
      {@const members = online.filter((p) => p.channel === ch.id)}
      <div class="row" class:current>
        <button class="channel" aria-current={current} title={$tr(ch.name)} onclick={() => selectChannel(ch.id)}>
          <Icon name="hash" size={18} />
          <span>{$tr(ch.name)}</span>
          {#if channelUnread[ch.id]}<b>{channelUnread[ch.id]}</b>{/if}
          <small><Icon name="users" size={13} />{members.length + Number(current)}</small>
        </button>
        {#if canDelete(ch.id, ch.owner)}
          <button class="mini" title={$tr('Удалить канал')} onclick={() => { creating = false; confirmId = ch.id; }}>
            <Icon name="trash" size={14} />
          </button>
        {/if}
      </div>
      {#if current}
        <div class="members">
          {#each members as p (p.id)}
            {@const ping = $peerStats[p.id]?.rttMs ?? null}
            {@const pending = p.link !== 'connected'}
            {@const count = dmUnread[p.clientId || 'id:' + p.id]}
            <button class="person" class:selected={$chatView === 'dm' && $dmTarget === p.id}
              title={p.about ? $tr('Личное сообщение · {name} · {about}', { name: p.name, about: p.about }) : $tr('Личное сообщение · {name}', { name: p.name })}
              onclick={() => { openDmWith(p.id); onselect(); }}
              oncontextmenu={(e) => { e.preventDefault(); menu.set({ id: p.id, x: e.clientX, y: e.clientY }); }}>
              <Avatar name={p.name} src={p.avatar} size={34} speaking={p.speaking} />
              <div class="info">
                <div class="name"><span>{p.name}</span>{#if p.admin}<em>{$tr('Хост')}</em>{/if}</div>
                <small>
                  <i class={pending ? '' : pingClass(ping)}></i>
                  {pending ? $tr('Подключение…') : ping === null ? $tr('В сети') : $tr('{ms} мс', { ms: Math.round(ping) })}
                  {#if p.about}<span> · {p.about}</span>{/if}
                </small>
              </div>
              {#if count}<b>{count}</b>{/if}
              {#if p.state.screen}<Icon name="monitor" size={15} />{/if}
              {#if p.state.camera}<Icon name="camera" size={15} />{/if}
              {#if p.localMuted}<Icon name="volume-off" size={15} />{/if}
              {#if p.state.deafened}<Icon name="headphones-off" size={15} />
              {:else if p.serverMuted || p.state.muted}<span class:forced={p.serverMuted} title={p.serverMuted ? $tr('Микрофон отключён администратором') : $tr('Микрофон отключён')}><Icon name="mic-off" size={15} /></span>
              {:else if p.speaking}<div class="voice" title={$tr('Говорит')}><i></i><i></i><i></i></div>{/if}
            </button>
          {:else}
            <p>{$tr('Вы пока одни в канале')}</p>
          {/each}
        </div>
      {/if}
    {/each}
  </div>
  <button class="chats" onclick={onchats}><Icon name="message" size={18}/>{$tr('Переписки')}{#if unread}<b>{unread}</b>{/if}</button>
</div>

<style>
  .tree { display:flex; flex-direction:column; background:var(--side); min-height:0; height:100%; }
  .server, .address, .heading, .row, .channel, form, small, .person, .name, .voice, .chats {
    display:flex; align-items:center; gap:8px; min-width:0;
  }
  .server { height:var(--room-head); border-bottom:1px solid var(--border); padding:0 17px; gap:12px; flex:none; }
  .info, .channel span, .name span { min-width:0; flex:1; }
  strong, span { display:block; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  strong { font-size:15px; }
  button:where(:not(.btn)) { background:transparent; border:0; padding:0; cursor:pointer; }
  button { display:flex; align-items:center; color:inherit; border-radius:10px; }
  button:disabled { cursor:default; opacity:0.5; }
  .confirm .btn { display:inline-flex; }
  button:hover, .person.selected { background:var(--bg-hover); color:var(--text); }
  .address { color:var(--text-dim); font-size:12px; max-width:100%; margin-top:3px; gap:6px; }
  /* Name moved up to the title bar: the address/code is now the only
     line in the block, so it takes the heading's place at full size. */
  .address.prominent { color:var(--text); font-size:15px; font-weight:600; margin-top:0; }
  .address:hover { color:var(--accent); background:none; }
  .heading { font-size:11px; text-transform:uppercase; letter-spacing:1px; font-weight:650; color:var(--text-dim); justify-content:space-between; padding:16px 12px 8px 19px; }
  .mini { flex:none; height:28px; width:28px; justify-content:center; }
  form, .confirm { padding:3px 12px 10px; gap:4px; overflow-wrap:anywhere; }
  form input { min-width:0; flex:1; padding:6px; }
  .confirm div { margin-bottom:6px; }
  .list { overflow:auto; flex:1; padding:0 10px; }
  .row { border-radius:10px; color:var(--text-dim); gap:1px; margin-bottom:3px; }
  .current { color:var(--accent); background:var(--soft); }
  .channel { flex:1; padding:0 10px; height:39px; font-weight:600; text-align:left; }
  small { font-size:11.5px; color:var(--text-dim); white-space:nowrap; gap:4px; }
  .members { padding:3px 0 10px 6px; }
  .person { text-align:left; gap:6px; width:100%; padding:9px 7px; color:var(--text-dim); }
  .person .info { margin-left:5px; }
  .person :global(svg) { flex-shrink:0; }
  .name { color:var(--text); font-size:13.5px; font-weight:600; gap:5px; margin-bottom:3px; }
  em { font:600 10px var(--font); color:var(--accent); padding:2px 5px; background:var(--soft); border-radius:5px; }
  i { background:currentColor; width:6px; height:6px; border-radius:6px; flex:none; }
  .ok, .voice { color:var(--live); }
  .bad, .forced { color:var(--danger); }
  .warn { color:#d59936; }
  .voice { gap:2px; }
  .voice i { width:3px; height:8px; }
  .voice i:nth-child(2) { height:16px; }
  p { margin:10px; font-size:12px; color:var(--text-dim); }
  b { font-size:11px; background:var(--accent); color:var(--accent-text); border-radius:10px; padding:2px 6px; }
  .chats { margin:10px; padding:12px; background:var(--surface); font-weight:600; gap:10px; }
  .chats b { margin-left:auto; }
</style>
