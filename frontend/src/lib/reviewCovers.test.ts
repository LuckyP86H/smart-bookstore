import { describe, expect, it } from 'vitest';
import { fetchListingBooks, missingListingIds } from './reviewCovers';

const pair = (listingId: bigint, candidateListingId = 0n) => ({ listingId, candidateListingId });

describe('missingListingIds', () => {
  it('asks once for each listing a suggestion is about', () => {
    expect(missingListingIds([pair(1n, 2n), pair(2n, 3n), pair(1n)], new Set())).toEqual([
      1n,
      2n,
      3n,
    ]);
  });

  it('never asks about a reference book, whose candidate id is 0', () => {
    expect(missingListingIds([pair(4n), pair(0n)], new Set())).toEqual([4n]);
  });

  it('skips listings already known, fetched, or tried', () => {
    expect(missingListingIds([pair(1n, 2n), pair(3n)], new Set([2n, 3n]))).toEqual([1n]);
  });

  it('asks for nothing when there are no suggestions', () => {
    expect(missingListingIds([], new Set())).toEqual([]);
  });
});

describe('fetchListingBooks', () => {
  it('hands each book over as it arrives, keyed by the id asked for', async () => {
    const arrived: bigint[] = [];
    const found = await fetchListingBooks(
      [1n, 2n],
      async (id) => ({ id: id + 100n }),
      (id) => arrived.push(id),
    );
    expect(arrived).toEqual([1n, 2n]);
    expect([...found.keys()]).toEqual([1n, 2n]);
  });

  it('a failed or empty lookup leaves that jacket plain, not the rest', async () => {
    const found = await fetchListingBooks([1n, 2n, 3n], async (id) => {
      if (id === 1n) throw new Error('down');
      return id === 2n ? undefined : { id };
    });
    expect([...found.keys()]).toEqual([3n]);
  });

  it('asks a few at a time, not a hundred at once', async () => {
    let inFlight = 0;
    let most = 0;
    const ids = Array.from({ length: 30 }, (_, i) => BigInt(i + 1));
    const found = await fetchListingBooks(ids, async (id) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return { id };
    });
    expect(found.size).toBe(30);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(6);
  });

  it('asks for nothing when there is nothing missing', async () => {
    const getBook = async () => {
      throw new Error('asked');
    };
    expect(await fetchListingBooks([], getBook)).toEqual(new Map());
  });
});
