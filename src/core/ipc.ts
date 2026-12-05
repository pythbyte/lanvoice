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

interface NetMsgPayload {
  generation: number;
  text: string;
}

export const ipc = {
  localIp: () => invoke<string>('local_ip'),
  hostStart: (port: number, password: string | null) =>
    invoke<number>('host_start', { port, password }),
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
  downloadFile: (id: string, url: string, name: string, fingerprint: string) =>
    invoke<string>('download_file', { id, url, name, fingerprint }),
  revealFile: (path: string) => invoke<void>('reveal_file', { path }),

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
    listen<FileFailed>('file-error', (e) => cb(e.payload))
};
