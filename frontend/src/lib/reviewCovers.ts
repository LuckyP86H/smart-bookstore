// The review screen's jackets: a suggestion carries no genre or cover, so
// each listing's come from the catalogue the app already loaded, and the
// ones it does not have (a filter, or another page) are looked up once.
// A book from the reference data is not a listing — its candidate id is 0
// and it is never looked up, so its jacket stays plain rather than guessed.

export interface SuggestionListings {
  listingId: bigint;
  candidateListingId: bigint;
}

/**
 * The listings worth looking up: every listing a suggestion is about,
 * once each, minus the ones already known (in the catalogue, fetched, or
 * already tried and failed — a plain jacket beats asking again on every
 * refresh of the suggestions).
 */
export function missingListingIds(
  suggestions: readonly SuggestionListings[],
  known: ReadonlySet<bigint>,
): bigint[] {
  const missing = new Set<bigint>();
  for (const { listingId, candidateListingId } of suggestions) {
    for (const id of [listingId, candidateListingId]) {
      if (id !== 0n && !known.has(id)) missing.add(id);
    }
  }
  return [...missing];
}

// Fifty suggestions can mean a hundred listings. Asking for all of them at
// once would bury the API (and the browser's connection pool) for the sake
// of decoration, so a few at a time — and each book is handed over as it
// arrives, so the first jackets fill in without waiting for the slowest.
const AT_ONCE = 6;

/**
 * Look listings up, a few at a time. A lookup that fails (or answers with
 * no book) is skipped, never fatal: that jacket stays plain and the pair
 * can still be answered. `onBook` fires as each book arrives; the returned
 * map holds them all.
 */
export async function fetchListingBooks<B extends { id: bigint }>(
  ids: readonly bigint[],
  getBook: (id: bigint) => Promise<B | undefined>,
  onBook: (id: bigint, book: B) => void = () => {},
): Promise<Map<bigint, B>> {
  const found = new Map<bigint, B>();
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      try {
        const book = await getBook(id);
        // Key by the id asked for: that is the listing the jacket belongs
        // to, whatever the answer claims.
        if (book) {
          found.set(id, book);
          onBook(id, book);
        }
      } catch {
        // Plain jacket; see above.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, ids.length) }, worker));
  return found;
}
