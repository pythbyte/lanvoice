<script lang="ts">
  import { tick } from 'svelte';
  import {
    pickFilesFor,
    serverMute,
    setLocalMute,
    setVolume,
    watch,
    watchCam
  } from '../core/controller';
  import { dmTarget, menu, peers, peerStats, session } from '../core/state';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';

  let el = $state<HTMLDivElement>();
  let left = $state(0);
  let top = $state(0);

  const peer = $derived($menu ? ($peers[$menu.id] ?? null) : null);
  const pingMs = $derived(peer ? ($peerStats[peer.id]?.rttMs ?? null) : null);

  $effect(() => {
    const m = $menu;
    if (!m) return;
    left = m.x;
    top = m.y;
    void tick().then(() => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      left = Math.max(8, Math.min(m.x, window.innerWidth - r.width - 8));
      top = Math.max(8, Math.min(m.y, window.innerHeight - r.height - 8));
    });
  });

  function close() {
    menu.set(null);
  }

  function message() {
    if (peer) dmTarget.set(peer.id);
    close();
  }

  function file() {
    if (peer) void pickFilesFor(peer.id);
    close();
  }

  function localMute() {
    if (peer) setLocalMute(peer.id, !peer.localMuted);
    close();
  }

  function globalMute() {
    if (peer) serverMute(peer.id, !peer.serverMuted);
    close();
  }

  function toggleWatch() {
    if (peer) watch(peer.id, !peer.watching);
    close();
  }

  function toggleCamWatch() {
    if (peer) watchCam(peer.id, !peer.camWatching);
    close();
  }

  function outside(e: PointerEvent) {
    if (el && e.target instanceof Node && el.contains(e.target)) return;
    close();
  }
</script>

<svelte:window
  onpointerdown={outside}
  onkeydown={(e) => e.key === 'Escape' && close()}
  onblur={close}
  onresize={close}
/>

{#if $menu && peer}
  <div
    class="menu panel"
    role="menu"
    tabindex="-1"
    bind:this={el}
    style:left={`${left}px`}
    style:top={`${top}px`}
    oncontextmenu={(e) => e.preventDefault()}
  >
    <div class="head">
      <Avatar name={peer.name} src={peer.avatar} color={peer.color} size={32} />
      <div class="who">
        <div class="name">
          {peer.name}
          {#if peer.admin}<span class="crown" title="Администратор"><Icon name="crown" size={13} /></span>{/if}
        </div>
        {#if peer.about}<div class="about dim">{peer.about}</div>{/if}
      </div>
    </div>

    <div class="ping-row">
      <Icon name="activity" size={15} />
      <span>Пинг до пользователя</span>
      <span
        class="dim pct"
        style:color={pingMs === null ? undefined : pingMs > 150 ? 'var(--danger)' : pingMs > 80 ? 'var(--accent)' : undefined}
        >{pingMs === null ? '—' : `${Math.round(pingMs)} мс`}</span
      >
    </div>

    <button class="item" role="menuitem" onclick={message}>
      <Icon name="message" size={15} />Отправить личное сообщение
    </button>
    <button class="item" role="menuitem" onclick={file}>
      <Icon name="clip" size={15} />Отправить файл
    </button>
    {#if peer.state.screen && peer.channel === $session.channel}
      <button class="item" role="menuitem" onclick={toggleWatch}>
        <Icon name="eye" size={15} />{peer.watching
          ? 'Прекратить смотреть экран'
          : 'Смотреть экран'}
      </button>
    {/if}
    {#if peer.state.camera && peer.channel === $session.channel}
      <button class="item" role="menuitem" onclick={toggleCamWatch}>
        <Icon name="camera" size={15} />{peer.camWatching
          ? 'Прекратить смотреть камеру'
          : 'Смотреть камеру'}
      </button>
    {/if}

    <div class="volume">
      <div class="vrow">
        <Icon name="volume" size={15} />
        <span>Громкость</span>
        <span class="dim pct">{Math.round(peer.volume * 100)}%</span>
      </div>
      <input
        type="range"
        min="0"
        max="2"
        step="0.05"
        value={peer.volume}
        oninput={(e) => setVolume(peer.id, Number(e.currentTarget.value))}
        ondblclick={() => setVolume(peer.id, 1)}
      />
    </div>

    <button class="item" role="menuitem" onclick={localMute}>
      <Icon name={peer.localMuted ? 'volume' : 'volume-off'} size={15} />
      {peer.localMuted ? 'Размутить у себя' : 'Замутить у себя'}
    </button>

    {#if $session.admin}
      <div class="sep"></div>
      <button class="item danger" role="menuitem" onclick={globalMute}>
        <Icon name={peer.serverMuted ? 'mic' : 'mic-off'} size={15} />
        {peer.serverMuted ? 'Размутить у всех' : 'Замутить у всех'}
      </button>
    {/if}
  </div>
{/if}

<style>
  .menu {
    position: fixed;
    z-index: 50;
    width: 272px;
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
  }
  .head {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 8px 10px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 4px;
  }
  .who {
    min-width: 0;
  }
  .name {
    font-weight: 600;
    display: flex;
    align-items: center;
    gap: 6px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .crown {
    color: var(--accent);
    display: inline-flex;
  }
  .about {
    font-size: 12px;
    word-break: break-word;
  }
  .item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border: 0;
    background: transparent;
    border-radius: 8px;
    cursor: pointer;
    text-align: left;
  }
  .item:hover {
    background: var(--bg-hover);
  }
  .item.danger {
    color: var(--danger);
  }
  .ping-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
  }
  .volume {
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .vrow {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .pct {
    margin-left: auto;
  }
  .sep {
    height: 1px;
    background: var(--border);
    margin: 4px 0;
  }
  input[type='range'] {
    width: 100%;
    accent-color: var(--accent);
  }
</style>
