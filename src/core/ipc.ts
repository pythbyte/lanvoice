import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { Envelope, FileOffer, Message } from './bindings';

export interface FileProgress {
  id: string;
  received: number;
  total: number;
}

export interface FileDone {
  id: string;
  path: string;
}

export interface FileFailed {
  id: string;
  message: string;
}

export interface DownloadOutcome {
  status: 'done' | 'paused' | 'cancelled';
  path: string;
}

export interface DiscoveredServer {
  addr: string;
  name: string;
  password_protected: boolean;
  peers: number;
  version: number;
}

interface NetMsgPayload {
  generation: number;
  text: string;
}

export const ipc = {
  localIp: () => invoke<string>('local_ip'),
  scanLan: () => invoke<DiscoveredServer[]>('scan_lan'),
  hostStart: (port: number, password: string | null, name: string | null) =>
    invoke<number>('host_start', { port, password, name }),
  hostStop: () => invoke<void>('host_stop'),
  connect: (
    addr: string,
    name: string,
    password: string | null,
    avatar: string | null,
    about: string,
    color: string,
    generation: number
  ) => invoke<void>('connect', { addr, name, password, avatar, about, color, generation }),
  disconnect: () => invoke<void>('disconnect'),
  send: (msg: Message) => invoke<void>('send', { msg: JSON.stringify({ v: 1, ...msg }) }),
  shareFile: (path: string) => invoke<FileOffer>('share_file', { path }),
  revokeFile: (id: string) => invoke<void>('revoke_file', { id }),
  downloadFile: (id: string, url: string, name: string, fingerprint: string, hash: string) =>
    invoke<DownloadOutcome>('download_file', { id, url, name, fingerprint, hash }),
  pauseDownload: (id: string) => invoke<void>('pause_download', { id }),
  cancelDownload: (id: string) => invoke<void>('cancel_download', { id }),
  revealFile: (path: string) => invoke<void>('reveal_file', { path }),
  savePastedImage: (data: number[], ext: string) =>
    invoke<string>('save_pasted_image', { data, ext }),
  cacheImage: (path: string) => invoke<string>('cache_chat_image', { path }),
  setTrayState: (muted: boolean, deafened: boolean, enabled: boolean, unreadCount: number) =>
    invoke<void>('set_tray_state', { muted, deafened, enabled, unread: unreadCount }),

  // Messages and close events carry the session generation that produced
  // them, so events from a previous session can be ignored safely.
  onMessage: (cb: (env: Envelope, generation: number) => void): Promise<UnlistenFn> =>
    listen<NetMsgPayload>('net-msg', (e) => {
      try {
        cb(JSON.parse(e.payload.text) as Envelope, e.payload.generation);
      } catch {
        return;
      }
    }),
  onClosed: (cb: (generation: number) => void): Promise<UnlistenFn> =>
    listen<number>('net-closed', (e) => cb(e.payload)),
  onFileProgress: (cb: (p: FileProgress) => void): Promise<UnlistenFn> =>
    listen<FileProgress>('file-progress', (e) => cb(e.payload)),
  onFileDone: (cb: (p: FileDone) => void): Promise<UnlistenFn> =>
    listen<FileDone>('file-done', (e) => cb(e.payload)),
  onFileError: (cb: (p: FileFailed) => void): Promise<UnlistenFn> =>
    listen<FileFailed>('file-error', (e) => cb(e.payload)),
  // Tray menu toggles are emitted by Rust; the actual mute/deafen state
  // lives here in the frontend, so the toggle is applied by the controller.
  onLanFound: (cb: (server: DiscoveredServer) => void): Promise<UnlistenFn> =>
    listen<DiscoveredServer>('lan-found', (e) => cb(e.payload)),
  onTrayToggle: (cb: (kind: 'mute' | 'deafen') => void): Promise<UnlistenFn> =>
    listen<string>('tray-toggle', (e) => {
      if (e.payload === 'mute' || e.payload === 'deafen') cb(e.payload);
    })
};
