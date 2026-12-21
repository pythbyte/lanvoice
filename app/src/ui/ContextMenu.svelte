<script lang="ts">
  import { cubicIn } from 'svelte/easing';
  import { scale } from 'svelte/transition';
  import { ms } from './motion';
  import { settings } from '../core/settings';
  import { tick } from 'svelte';
  import { pickFilesFor, serverMute, setLocalMute, setVolume } from '../core/controller';
  import { watchPeerStream } from '../core/stage';
  import { chatView, dmTarget, menu, peers, session } from '../core/state';
  import Avatar from './Avatar.svelte';
  import Icon from './Icon.svelte';
  import { tr } from '../core/i18n';

  let el = $state<HTMLDivElement>();
  let left = $state(0);
  let top = $state(0);

  const peer = $derived($menu ? ($peers[$menu.id] ?? null) : null);

  $effect(() => {
    const m = $menu;
    if (!m) return;
    const zoom = $settings.uiScale;
    left = m.x / zoom;
    top = m.y / zoom;
    void tick().then(() => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      left = Math.max(8, Math.min(m.x / zoom, (window.innerWidth - r.width) / zoom - 8));
      top = Math.max(8, Math.min(m.y / zoom, (window.innerHeight - r.height) / zoom - 8));
    });
  });

  function close() {
    menu.set(null);
  }

  function message() {
    if (peer) {
      dmTarget.set(peer.id);
      chatView.set('dm');
    }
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
    if (peer) watchPeerStream(peer, 'screen', !peer.watching);
    close();
  }

  function toggleCamWatch() {
    if (peer) watchPeerStream(peer, 'cam', !peer.camWatching);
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
    out:scale={{ start: 0.95, duration: ms(110), easing: cubicIn }}
    role="menu"
    tabindex="-1"
    bind:this={el}
    style:left={`${left}px`}
    style:top={`${top}px`}
    oncontextmenu={(e) => e.preventDefault()}
  >
    <div class="head">
      <Avatar name={peer.name} src={peer.avatar} size={32} />
      <div class="who">
        <div class="name">
          {peer.name}
          {#if peer.admin}<span class="host-badge" title={$tr('Администратор')}>{$tr('ХОСТ')}</span>{/if}
        </div>
        {#if peer.about}<div class="about dim">{peer.about}</div>{/if}
      </div>
    </div>

    <button class="item" role="menuitem" onclick={message}>
      <Icon name="message" size={15} />{$tr('Отправить личное сообщение')}
    </button>
    <button class="item" role="menuitem" onclick={file}>
      <Icon name="clip" size={15} />{$tr('Отправить файл')}
    </button>
    {#if peer.state.screen && peer.channel === $session.channel}
      <button class="item" role="menuitem" onclick={toggleWatch}>
        <Icon name="eye" size={15} />{peer.watching
          ? $tr('Прекратить смотреть экран')
          : $tr('Смотреть экран')}
      </button>
    {/if}
    {#if peer.state.camera && peer.channel === $session.channel}
      <button class="item" role="menuitem" onclick={toggleCamWatch}>
        <Icon name="camera" size={15} />{peer.camWatching
          ? $tr('Прекратить смотреть камеру')
          : $tr('Смотреть камеру')}
      </button>
    {/if}

    <div class="volume">
      <div class="vrow">
        <Icon name="volume" size={15} />
        <span>{$tr('Громкость')}</span>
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
      {peer.localMuted ? $tr('Размутить у себя') : $tr('Замутить у себя')}
    </button>

    {#if $session.admin}
      <div class="sep"></div>
      <button class="item danger" role="menuitem" onclick={globalMute}>
        <Icon name={peer.serverMuted ? 'mic' : 'mic-off'} size={15} />
        {peer.serverMuted ? $tr('Размутить у всех') : $tr('Замутить у всех')}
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
  .host-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--accent);
    color: #fff;
    font-size: 10px;
    font-weight: 700;
    line-height: 1.4;
    letter-spacing: 0.06em;
    flex: none;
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
  .menu > * {
    animation: lv-menu-item-in 0.22s var(--ease-out) backwards;
  }
  .menu > :nth-child(2) {
    animation-delay: 0.02s;
  }
  .menu > :nth-child(3) {
    animation-delay: 0.04s;
  }
  .menu > :nth-child(4) {
    animation-delay: 0.06s;
  }
  .menu > :nth-child(5) {
    animation-delay: 0.08s;
  }
  .menu > :nth-child(6) {
    animation-delay: 0.1s;
  }
  .menu > :nth-child(n + 7) {
    animation-delay: 0.12s;
  }
  .item {
    transition:
      background-color 0.12s ease,
      color 0.12s ease,
      transform 0.12s var(--ease-out);
  }
  .item:hover {
    transform: translateX(2px);
  }
</style>
