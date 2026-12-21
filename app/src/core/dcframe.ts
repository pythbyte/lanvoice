import { tr } from './i18n';
const PREFIX = '~c|';
const CHUNK_CHARS = 60_000;
const DIRECT_LIMIT = 60_000;
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;
const DRAIN_TIMEOUT_MS = 60_000;
const MAX_ASSEMBLED_CHARS = 9 * 1024 * 1024;
const MAX_CHUNKS = 400;

const chains = new WeakMap<RTCDataChannel, Promise<void>>();
let frameSeq = 0;

function ensureOpen(dc: RTCDataChannel): void {
  if (dc.readyState !== 'open') throw new Error(tr('P2P-канал закрыт'));
}

function drain(dc: RTCDataChannel): Promise<void> {
  if (dc.bufferedAmount <= HIGH_WATER) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    dc.bufferedAmountLowThreshold = LOW_WATER;
    const timer = setTimeout(() => finish(new Error(tr('P2P-канал не успевает отправлять данные'))), DRAIN_TIMEOUT_MS);
    const onLow = () => finish();
    const onClose = () => finish(new Error(tr('P2P-канал закрыт')));
    const finish = (err?: Error) => {
      clearTimeout(timer);
      dc.removeEventListener('bufferedamountlow', onLow);
      dc.removeEventListener('close', onClose);
      if (err) reject(err);
      else resolve();
    };
    dc.addEventListener('bufferedamountlow', onLow);
    dc.addEventListener('close', onClose);
  });
}

function cutPoints(text: string): number[] {
  const cuts = [0];
  let pos = 0;
  while (pos < text.length) {
    let end = Math.min(pos + CHUNK_CHARS, text.length);
    if (end < text.length) {
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    }
    cuts.push(end);
    pos = end;
  }
  return cuts;
}

async function transmit(dc: RTCDataChannel, text: string): Promise<void> {
  if (text.length <= DIRECT_LIMIT) {
    await drain(dc);
    ensureOpen(dc);
    dc.send(text);
    return;
  }
  frameSeq += 1;
  const id = frameSeq.toString(36);
  const cuts = cutPoints(text);
  const count = cuts.length - 1;
  for (let i = 0; i < count; i += 1) {
    await drain(dc);
    ensureOpen(dc);
    dc.send(`${PREFIX}${id}|${i}|${count}|${text.slice(cuts[i], cuts[i + 1])}`);
  }
}

export function sendOverChannel(dc: RTCDataChannel, text: string): Promise<void> {
  const prev = chains.get(dc) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() => transmit(dc, text));
  chains.set(dc, next);
  return next;
}

export function createFrameReader(onText: (text: string) => void): (data: unknown) => void {
  let id = '';
  let expect = 0;
  let parts: string[] = [];
  let size = 0;

  const reset = () => {
    id = '';
    expect = 0;
    parts = [];
    size = 0;
  };

  return (data) => {
    if (typeof data !== 'string') return;
    if (!data.startsWith(PREFIX)) {
      onText(data);
      return;
    }
    const a = data.indexOf('|', PREFIX.length);
    const b = a < 0 ? -1 : data.indexOf('|', a + 1);
    const c = b < 0 ? -1 : data.indexOf('|', b + 1);
    if (c < 0) return;
    const frameId = data.slice(PREFIX.length, a);
    const index = Number(data.slice(a + 1, b));
    const count = Number(data.slice(b + 1, c));
    if (!Number.isInteger(index) || !Number.isInteger(count) || count < 1 || count > MAX_CHUNKS) return;
    if (index === 0) {
      reset();
      id = frameId;
      expect = count;
    } else if (frameId !== id || count !== expect || index !== parts.length) {
      reset();
      return;
    }
    const body = data.slice(c + 1);
    size += body.length;
    if (size > MAX_ASSEMBLED_CHARS) {
      reset();
      return;
    }
    parts.push(body);
    if (parts.length === expect) {
      const full = parts.join('');
      reset();
      onText(full);
    }
  };
}
