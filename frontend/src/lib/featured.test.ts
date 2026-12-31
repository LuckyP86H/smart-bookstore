import { describe, expect, it } from 'vitest';
import type { Book } from '../gen/bookstore_pb';
import { pickFeatured } from './featured';

const book = (id: number, over: Partial<Book> = {}): Book =>
  ({
    id: BigInt(id),
    title: `Book ${id}`,
    author: 'Author',
    stockQuantity: 3,
    averageRating: 0,
    totalSold: 0,
    createdAt: `2026-11-0${id}T00:00:00Z`,
    isSynthetic: false,
    ...over,
  }) as Book;

const shelf = (over: Record<number, Partial<Book>> = {}) =>
  [1, 2, 3, 4, 5, 6].map((id) => book(id, over[id]));
const shown = (books: Book[]) => pickFeatured(books).map((p) => `${p.reason} ${p.book.id}`);

describe('pickFeatured', () => {
  it('gives each reason its own book', () => {
    expect(shown(shelf({ 1: { averageRating: 5, totalSold: 9 }, 2: { totalSold: 4 } }))).toEqual([
      'rated 1',
      'sold 2',
      'newest 6',
    ]);
  });

  it('does not call a low rating or no sales a reason', () => {
    expect(shown(shelf({ 1: { averageRating: 3.9 } }))).toEqual([]);
  });

  it('leaves out books that are out of stock', () => {
    expect(shown(shelf({ 1: { averageRating: 5, stockQuantity: 0 }, 2: { averageRating: 4 } }))).toEqual([
      'rated 2',
      'newest 6',
    ]);
  });

  it('never calls an older listing the newest', () => {
    expect(shown(shelf({ 1: { averageRating: 5 }, 2: { totalSold: 1 }, 6: { stockQuantity: 0 } }))).toEqual([
      'rated 1',
      'sold 2',
    ]);
  });

  it('takes a real listing before a demo one', () => {
    expect(
      shown(shelf({ 1: { averageRating: 5, isSynthetic: true }, 2: { averageRating: 4.2 } }))[0],
    ).toBe('rated 2');
  });

  it('does not show two copies of the same book', () => {
    const same = { title: 'Dune', totalSold: 5, averageRating: 5 };
    expect(shown(shelf({ 1: same, 2: { ...same, title: 'DUNE' } }))).toEqual(['rated 1', 'newest 6']);
  });

  it('stays away when the catalogue is short', () => {
    expect(pickFeatured(shelf({ 1: { averageRating: 5 } }).slice(0, 5))).toEqual([]);
    expect(pickFeatured([])).toEqual([]);
  });
});
