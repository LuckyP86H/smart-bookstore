import { describe, expect, it } from 'vitest';
import { sameBookNotice } from './reviewAnswer';

const listings = { listingId: 9n, candidateListingId: 8n, workId: 0n };
const reference = { listingId: 9n, candidateListingId: 0n, workId: 4536n };

describe('sameBookNotice', () => {
  it('says the listings are together only when the book page shows both', async () => {
    const notice = await sameBookNotice(listings, { workRefId: 0n }, async () => [8n, 9n]);
    expect(notice).toEqual({
      text: 'Saved as the same book. Both listings are on one book page.',
      bookId: 9n,
    });
  });

  it('says so when the group check refused the answer', async () => {
    const notice = await sameBookNotice(listings, { workRefId: 0n }, async () => [9n]);
    expect(notice.text).toContain('were not grouped');
    expect(notice.bookId).toBeUndefined();
  });

  it('claims nothing when the book page cannot be read', async () => {
    const notice = await sameBookNotice(listings, { workRefId: 0n }, async () => {
      throw new Error('not found');
    });
    expect(notice.text).toContain('could not be loaded');
    expect(notice.bookId).toBeUndefined();
  });

  it('a reference book needs no lookup: the answer carries the link', async () => {
    const never = async () => {
      throw new Error('asked');
    };
    expect((await sameBookNotice(reference, { workRefId: 4536n }, never)).bookId).toBe(9n);
    expect((await sameBookNotice(reference, { workRefId: 0n }, never)).text).toContain('not linked');
  });
});
