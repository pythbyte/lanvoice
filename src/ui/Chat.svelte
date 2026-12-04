<script lang="ts">
  import { tick } from 'svelte';
  import { sendChat } from '../core/controller';
  import { chat } from '../core/state';
  import Icon from './Icon.svelte';
  import { formatTime } from './format';

  let text = $state('');
  let box = $state<HTMLDivElement>();

  $effect(() => {
    $chat;
    void tick().then(() => {
      if (box) box.scrollTop = box.scrollHeight;
    });
  });

  function submit() {
    sendChat(text);
    text = '';
  }
</script>

<div class="chat">
  <div class="messages" bind:this={box}>
    {#each $chat as m (m.id)}
      {#if m.system}
        <div class="system dim">{m.text}</div>
      {:else}
        <div class="msg">
          <div class="meta"><b>{m.name}</b> <span class="dim">{formatTime(m.ts)}</span></div>
          <div class="text">{m.text}</div>
        </div>
      {/if}
    {/each}
  </div>
  <div class="composer">
    <input
      class="input"
      placeholder="Сообщение в канал"
      bind:value={text}
      onkeydown={(e) => e.key === 'Enter' && submit()}
    />
    <button class="icon-btn" title="Отправить" onclick={submit}><Icon name="send" /></button>
  </div>
</div>

<style>
  .chat {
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
</style>
