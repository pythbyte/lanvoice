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

export const ipc = {
  localIp: () => invoke<string>('local_ip'),
  hostStart: (port: number, password: string | null) =>
    invoke<number>('host_start', { port, password }),
  hostStop: () => invoke<void>('host_stop'),
  connect: (addr: string, name: string, password: string | null) =>
    invoke<void>('connect', { addr, name, password }),
  disconnect: () => invoke<void>('disconnect'),
  send: (msg: Message) => invoke<void>('send', { msg: JSON.stringify({ v: 1, ...msg }) }),
  shareFile: (path: string) => invoke<FileOffer>('share_file', { path }),
  downloadFile: (id: string, url: string, name: string) =>
    invoke<string>('download_file', { id, url, name }),
  revealFile: (path: string) => invoke<void>('reveal_file', { path }),

  onMessage: (cb: (env: Envelope) => void): Promise<UnlistenFn> =>
    listen<string>('net-msg', (e) => cb(JSON.parse(e.payload) as Envelope)),
  onClosed: (cb: () => void): Promise<UnlistenFn> => listen('net-closed', () => cb()),
  onFileProgress: (cb: (p: FileProgress) => void): Promise<UnlistenFn> =>
    listen<FileProgress>('file-progress', (e) => cb(e.payload)),
  onFileDone: (cb: (p: FileDone) => void): Promise<UnlistenFn> =>
    listen<FileDone>('file-done', (e) => cb(e.payload)),
  onFileError: (cb: (p: FileFailed) => void): Promise<UnlistenFn> =>
    listen<FileFailed>('file-error', (e) => cb(e.payload))
};
