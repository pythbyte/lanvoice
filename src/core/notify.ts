import { isTauri } from '@tauri-apps/api/core';
import {
  isPermissionGranted,
  requestPermission,
  sendNotification
} from '@tauri-apps/plugin-notification';

// Desktop toasts via tauri-plugin-notification. Every failure is swallowed:
// notifications are a nicety, never a reason to break the app (e.g. in a
// plain browser run where the Tauri plugin does not exist).
let granted: boolean | null = null;

export async function ensureNotificationPermission(): Promise<boolean> {
  if (!isTauri()) return false;
  if (granted !== null) return granted;
  try {
    granted = await isPermissionGranted();
    if (!granted) granted = (await requestPermission()) === 'granted';
  } catch {
    granted = false;
  }
  return granted;
}

export async function showDesktopNotification(title: string, body: string): Promise<void> {
  if (!(await ensureNotificationPermission())) return;
  try {
    sendNotification({ title, body });
  } catch (e) {
    console.error('notification failed', e);
  }
}
