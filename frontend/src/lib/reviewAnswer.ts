// What to tell a person after "Yes, same book". The answer is always kept,
// but the listings are only grouped when nothing else says they differ, so
// the message reports what the book page shows, not what was asked for.

export interface AnswerNotice {
  text: string;
  /** A listing whose book page shows the result. */
  bookId?: bigint;
}

interface Pair {
  listingId: bigint;
  /** 0 when the pair is a listing and a book from the reference data. */
  candidateListingId: bigint;
  workId: bigint;
}

export async function sameBookNotice(
  pair: Pair,
  answer: { workRefId: bigint },
  /** The listings on a listing's book page. */
  listingsOnPage: (bookId: bigint) => Promise<bigint[]>,
): Promise<AnswerNotice> {
  if (pair.candidateListingId === 0n) {
    return answer.workRefId === pair.workId
      ? { text: 'Saved as the same book. The listing is on that book’s page.', bookId: pair.listingId }
      : { text: 'Your answer is saved, but the listing was not linked: a newer answer says otherwise.' };
  }
  let together: bigint[];
  try {
    together = await listingsOnPage(pair.listingId);
  } catch {
    return { text: 'Your answer is saved. The book page could not be loaded to check the result.' };
  }
  return together.includes(pair.candidateListingId)
    ? { text: 'Saved as the same book. Both listings are on one book page.', bookId: pair.listingId }
    : {
        text: 'Your answer is saved, but the listings were not grouped: another answer, or the evidence, says they are different books.',
      };
}
