import { writable } from './store';
import type { ChannelInfo, MediaState } from './bindings';
import type { Devices } from './media';

export type Status = 'idle' | 'connecting' | 'online';

export interface Session {
  status: Status;
  error: string | null;
  hosting: boolean;
  addr: string;
  shareAddr: string;
  meId: string;
  meName: string;
  channel: string;
}

export interface PeerView {
  id: string;
  name: string;
  channel: string;
  state: MediaState;
  speaking: boolean;
  volume: number;
  watching: boolean;
  cam: MediaStream | null;
  screen: MediaStream | null;
  link: RTCPeerConnectionState | 'none';
}

export interface LocalView {
  muted: boolean;
  deafened: boolean;
  pttDown: boolean;
  speaking: boolean;
  micAvailable: boolean;
  cam: MediaStream | null;
  screen: MediaStream | null;
}

export interface ChatItem {
  id: string;
  from: string;
  name: string;
  text: string;
  ts: number;
  system: boolean;
}

export interface Transfer {
  id: string;
  name: string;
  size: number;
  from: string;
  fromName: string;
  direction: 'in' | 'out';
  url: string;
  fingerprint: string;
  status: 'offered' | 'downloading' | 'done' | 'error' | 'revoked';
  received: number;
  path: string;
  error: string;
  ts: number;
}

export const initialSession: Session = {
  status: 'idle',
  error: null,
  hosting: false,
  addr: '',
  shareAddr: '',
  meId: '',
  meName: '',
  channel: ''
};

export const initialLocal: LocalView = {
  muted: false,
  deafened: false,
  pttDown: false,
  speaking: false,
  micAvailable: false,
  cam: null,
  screen: null
};

export const session = writable<Session>({ ...initialSession });
export const peers = writable<Record<string, PeerView>>({});
export const channels = writable<ChannelInfo[]>([]);
export const local = writable<LocalView>({ ...initialLocal });
export const chat = writable<ChatItem[]>([]);
export const transfers = writable<Transfer[]>([]);
export const devices = writable<Devices>({ mics: [], speakers: [], cameras: [] });
