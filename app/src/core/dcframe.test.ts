import { describe, expect, it } from 'vitest';
import { createFrameReader, sendOverChannel } from './dcframe';

class FakeChannel extends EventTarget {
  readyState = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  sent: string[] = [];
  send(text: string): void {
    if (text.length > 262144) throw new TypeError('message too large');
    this.sent.push(text);
  }
}

describe('dcframe', () => {
  it('passes small messages through unchanged', async () => {
    const dc = new FakeChannel();
    await sendOverChannel(dc as unknown as RTCDataChannel, '{"a":1}');
    expect(dc.sent).toEqual(['{"a":1}']);
  });

  it('splits and reassembles a multi-megabyte message with non-ASCII and emoji', async () => {
    const dc = new FakeChannel();
    const text = '{"x":"' + 'Привет😀'.repeat(900_000) + '"}';
    await sendOverChannel(dc as unknown as RTCDataChannel, text);
    expect(dc.sent.length).toBeGreaterThan(10);
    const out: string[] = [];
    const read = createFrameReader((t) => out.push(t));
    for (const frame of dc.sent) read(frame);
    expect(out).toHaveLength(1);
    expect(out[0] === text).toBe(true);
  });

  it('keeps message order when a big and a small message are queued together', async () => {
    const dc = new FakeChannel();
    const big = 'b'.repeat(500_000);
    void sendOverChannel(dc as unknown as RTCDataChannel, big);
    await sendOverChannel(dc as unknown as RTCDataChannel, 'small');
    const out: string[] = [];
    const read = createFrameReader((t) => out.push(t));
    for (const frame of dc.sent) read(frame);
    expect(out).toEqual([big, 'small']);
  });

  it('waits for the buffer to drain before sending more', async () => {
    const dc = new FakeChannel();
    dc.bufferedAmount = 5 * 1024 * 1024;
    let done = false;
    const p = sendOverChannel(dc as unknown as RTCDataChannel, 'hello').then(() => {
      done = true;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);
    dc.bufferedAmount = 0;
    dc.dispatchEvent(new Event('bufferedamountlow'));
    await p;
    expect(dc.sent).toEqual(['hello']);
  });

  it('rejects when the channel closes and drops broken sequences', async () => {
    const dc = new FakeChannel();
    dc.readyState = 'closed';
    await expect(sendOverChannel(dc as unknown as RTCDataChannel, 'x')).rejects.toThrow();
    const out: string[] = [];
    const read = createFrameReader((t) => out.push(t));
    read('~c|1|0|3|aa');
    read('~c|1|2|3|cc');
    read('~c|9|1|3|zz');
    expect(out).toEqual([]);
    read('{"ok":true}');
    expect(out).toEqual(['{"ok":true}']);
  });
});
