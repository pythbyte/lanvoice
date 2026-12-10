<script lang="ts">
  import type { Snippet } from 'svelte';
  import {
    applyAccountProfile,
    humanAuthError,
    loginAccount,
    registerAccount
  } from '../core/account';

  /**
   * Registration/login form shared by the first-run wizard
   * (FirstRunSetup) and the profile settings tab. The parent owns the
   * mode (register/login tabs live there because the wizard mixes in
   * its "no account" tab); this component owns the fields, validation,
   * busy/error state and the submit button. `onSuccess` receives the
   * display name to prefer locally (register only; '' on login so the
   * server profile wins) — persisting it and syncing the profile is
   * the parent's job.
   */
  let {
    mode,
    displayName = '',
    onSuccess,
    children
  }: {
    mode: 'register' | 'login';
    displayName?: string;
    onSuccess: (preferredName: string) => void | Promise<void>;
    children?: Snippet;
  } = $props();

  let regUsername = $state('');
  let regEmail = $state('');
  let regPassword = $state('');
  let regPasswordRepeat = $state('');
  let loginId = $state('');
  let loginPassword = $state('');
  let busy = $state(false);
  let error = $state<string | null>(null);

  async function submitRegister() {
    if (busy) return;
    const username = regUsername.trim().toLowerCase();
    const email = regEmail.trim().toLowerCase();
    if (!/^[a-z0-9_]{3,32}$/.test(username)) {
      error = 'Имя пользователя: 3–32 символа — латиница, цифры и нижнее подчёркивание';
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      error = 'Проверьте адрес электронной почты';
      return;
    }
    if (regPassword.length < 10) {
      error = 'Пароль должен быть не короче 10 символов';
      return;
    }
    if (regPassword !== regPasswordRepeat) {
      error = 'Пароли не совпадают';
      return;
    }
    busy = true;
    error = null;
    try {
      const data = await registerAccount(
        username,
        email,
        regPassword,
        displayName.trim() || undefined
      );
      applyAccountProfile(data.user);
      regPassword = '';
      regPasswordRepeat = '';
      await onSuccess(displayName.trim());
    } catch (e) {
      error = humanAuthError(e);
    } finally {
      busy = false;
    }
  }

  async function submitLogin() {
    if (busy) return;
    if (!loginId.trim() || !loginPassword) {
      error = 'Введите логин и пароль';
      return;
    }
    busy = true;
    error = null;
    try {
      const data = await loginAccount(loginId.trim(), loginPassword);
      applyAccountProfile(data.user);
      loginPassword = '';
      await onSuccess('');
    } catch (e) {
      error = humanAuthError(e);
    } finally {
      busy = false;
    }
  }

  function onEnterKey(e: KeyboardEvent) {
    if (e.key !== 'Enter') return;
    void (mode === 'register' ? submitRegister() : submitLogin());
  }
</script>

<div class="auth-form" onkeydown={onEnterKey} role="presentation">
  {#if mode === 'register'}
    <label>
      <span class="dim">Имя пользователя</span>
      <input
        class="input"
        bind:value={regUsername}
        maxlength="32"
        autocomplete="username"
        placeholder="3–32 символа: латиница, цифры, _"
      />
    </label>
    <label>
      <span class="dim">Электронная почта</span>
      <input
        class="input"
        type="email"
        bind:value={regEmail}
        maxlength="254"
        autocomplete="email"
        placeholder="you@example.com"
      />
    </label>
    <label>
      <span class="dim">Пароль (минимум 10 символов)</span>
      <input
        class="input"
        type="password"
        bind:value={regPassword}
        autocomplete="new-password"
      />
    </label>
    <label>
      <span class="dim">Повторите пароль</span>
      <input
        class="input"
        type="password"
        bind:value={regPasswordRepeat}
        autocomplete="new-password"
      />
    </label>
  {:else}
    <label>
      <span class="dim">Имя пользователя или email</span>
      <input class="input" bind:value={loginId} maxlength="254" autocomplete="username" />
    </label>
    <label>
      <span class="dim">Пароль</span>
      <input
        class="input"
        type="password"
        bind:value={loginPassword}
        autocomplete="current-password"
      />
    </label>
  {/if}

  {@render children?.()}

  {#if error}
    <div class="auth-error">{error}</div>
  {/if}

  <div class="actions">
    {#if mode === 'register'}
      <button class="btn primary" disabled={busy} onclick={() => void submitRegister()}>
        {busy ? 'Создаём аккаунт…' : 'Создать аккаунт'}
      </button>
    {:else}
      <button
        class="btn primary"
        disabled={busy || !loginId.trim() || !loginPassword}
        onclick={() => void submitLogin()}
      >
        {busy ? 'Входим…' : 'Войти'}
      </button>
    {/if}
  </div>
</div>

<style>
  .auth-form {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  label {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
    margin-top: 4px;
  }
  .auth-error {
    padding: 10px 12px;
    border: 1px solid var(--danger);
    border-radius: var(--radius);
    background: var(--bg-input);
    color: var(--danger);
    font-size: 13px;
    overflow-wrap: anywhere;
  }
</style>
