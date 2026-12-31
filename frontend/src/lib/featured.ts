import type { Book } from '../gen/bookstore_pb';

export type Reason = 'newest' | 'rated' | 'sold';

export interface Pick {
  book: Book;
  reason: Reason;
}

const WELL_RATED = 4;
// Below this the grid is short enough to be its own display.
const FEWEST_BOOKS = 6;

const name = (b: Book): string => `${b.title}|${b.author}`.toLowerCase();

/** The first book by `better`, taking real listings before demo ones. */
const best = (books: Book[], better: (a: Book, b: Book) => number): Book | undefined =>
  [...books].sort((a, b) => Number(a.isSynthetic) - Number(b.isSynthetic) || better(a, b))[0];

/**
 * Up to three in-stock books to put out front, each for a fact the listing
 * itself records. Empty unless there are at least two to show.
 */
export function pickFeatured(books: Book[]): Pick[] {
  if (books.length < FEWEST_BOOKS) return [];
  const picks: Pick[] = [];
  const add = (reason: Reason, fits: (b: Book) => boolean, better: (a: Book, b: Book) => number) => {
    const taken = new Set(picks.map((p) => name(p.book)));
    const open = books.filter((b) => b.stockQuantity > 0 && fits(b) && !taken.has(name(b)));
    const book = best(open, better);
    if (book) picks.push({ book, reason });
  };
  add(
    'rated',
    (b) => b.averageRating >= WELL_RATED,
    (a, b) => b.averageRating - a.averageRating || b.totalSold - a.totalSold,
  );
  add('sold', (b) => b.totalSold > 0, (a, b) => b.totalSold - a.totalSold);
  // "Newest" is a claim about every listing, so it is the newest or nothing.
  const dated = books.filter((b) => !Number.isNaN(Date.parse(b.createdAt)));
  const latest = Math.max(...dated.map((b) => Date.parse(b.createdAt)));
  add('newest', (b) => Date.parse(b.createdAt) === latest, () => 0);
  return picks.length > 1 ? picks : [];
}
