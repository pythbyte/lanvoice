import { register, unregisterAll } from '@tauri-apps/plugin-global-shortcut';

export async function bindPtt(shortcut: string, down: () => void, up: () => void): Promise<void> {
  await unregisterAll();
  await register(shortcut, (e) => {
    if (e.state === 'Pressed') down();
    else if (e.state === 'Released') up();
  });
}

export async function unbindPtt(): Promise<void> {
  try {
    await unregisterAll();
  } catch {
    return;
  }
}
