import { describe, expect, it } from 'vitest';
import { planStickerStore, type BlobIndex } from './history';

const refs = (entries: Array<[string, number, number]>) =>
  new Map(entries.map(([hash, size, ts]) => [hash, { size, ts }]));

describe('planStickerStore', () => {
  it('stores one blob for any number of references', () => {
    const { next, removed } = planStickerStore({}, 'srv', refs([['h1', 100, 5]]), [], 1000);
    expect(Object.keys(next)).toEqual(['h1']);
    expect(next.h1.uses.srv).toBe(5);
    expect(removed).toEqual([]);
  });

  it('keeps blobs shared with another server', () => {
    const index: BlobIndex = { h1: { size: 100, uses: { a: 1, b: 2 } } };
    const { next, removed } = planStickerStore(index, 'a', refs([]), [], 1000);
    expect(next.h1.uses).toEqual({ b: 2 });
    expect(removed).toEqual([]);
  });

  it('drops unreferenced blobs and evicted servers', () => {
    const index: BlobIndex = {
      h1: { size: 100, uses: { a: 1 } },
      h2: { size: 100, uses: { old: 9 } }
    };
    const { next, removed } = planStickerStore(index, 'a', refs([]), ['old'], 1000);
    expect(next).toEqual({});
    expect(removed.sort()).toEqual(['h1', 'h2']);
  });

  it('evicts the oldest messages first when over budget', () => {
    const { next, removed } = planStickerStore(
      { h1: { size: 400, uses: { s: 1 } } },
      's',
      refs([
        ['h1', 400, 1],
        ['h2', 400, 3],
        ['h3', 400, 2]
      ]),
      [],
      1000
    );
    expect(Object.keys(next).sort()).toEqual(['h2', 'h3']);
    expect(removed).toEqual(['h1']);
  });
});
