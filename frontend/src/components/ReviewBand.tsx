import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { createCustomerClient, createMerchantClient } from '../api/client';
import type { Book, ReviewProposal } from '../gen/bookstore_pb';
import { Genre } from '../gen/bookstore_pb';
import { errorText } from '../lib/errors';
import { toEvidence, vetoText } from '../lib/evidence';
import { plural } from '../lib/format';
import { sameBookNotice, type AnswerNotice } from '../lib/reviewAnswer';
import { fetchListingBooks, missingListingIds } from '../lib/reviewCovers';
import { usePageTitle } from '../lib/usePageTitle';
import EvidenceList from './EvidenceList';
import { Cover } from './Jacket';
import Link from './Link';
import './ReviewBand.css';

// The review band (P4 PR 5, plan §3.5/§9 Step 6): proposed evidence,
// shown WITH its evidence bands — the human reads the evidence, the
// model never silently decides in the band. Confirming or rejecting
// a proposal writes through AssertIdentity, the same assertions
// write path assisted entry uses. A "not the same" assertion
// suppresses the proposal (and any identical re-proposal) from then
// on; a confirmed link survives re-derivation because the assertion,
// not the derived link, is the stored truth.
//
// Residue proposals (§16.6 items 11 and 38) pair a listing with
// ANOTHER LISTING rather than a reference work: two listings that may
// be the same book, neither found in the reference. They assert with
// candidate_kind "listing"; "same" groups them under one local work
// (the residue group check can still refuse it), "not the same" keeps
// them apart for good.

type MerchantClient = ReturnType<typeof createMerchantClient>;
type CustomerClient = ReturnType<typeof createCustomerClient>;

interface ReviewBandProps {
  client: MerchantClient;
  customerClient: CustomerClient;
  /** The catalogue's listings, or null while they load. */
  books: Book[] | null;
}

interface BandsShape {
  identifier_band?: string;
  title_band?: string;
  author_band?: string;
  year_band?: string;
  publisher_band?: string;
  language_band?: string;
  pages_band?: string;
  work_veto?: string[];
  edition_veto?: string[];
}

function parseBands(json: string): BandsShape {
  try {
    return JSON.parse(json) as BandsShape;
  } catch {
    return {};
  }
}

function ReviewBand({ client, customerClient, books }: ReviewBandProps) {
  usePageTitle('Review band');
  const [proposals, setProposals] = useState<ReviewProposal[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<AnswerNotice | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [fetched, setFetched] = useState<ReadonlyMap<bigint, Book>>(new Map());
  // Listings already looked up (or tried and failed), so answering one pair
  // and refreshing the suggestions does not ask for every cover again.
  const tried = useRef(new Set<bigint>());

  // One fetch used by the mount effect and by reloads after an action.
  // The initial state is already "loading", so the effect sets state
  // only after the await (react-hooks/set-state-in-effect); a reload
  // sets "loading" in its event handler.
  const load = useCallback(
    async (isCancelled: () => boolean = () => false) => {
      try {
        const response = await client.listReviewBand({ limit: 50 });
        if (isCancelled()) return;
        setEnabled(response.enabled);
        setProposals(response.proposals);
        setError(null);
      } catch (err) {
        if (isCancelled()) return;
        setError(errorText(err, 'The suggestions could not be loaded.'));
      } finally {
        if (!isCancelled()) setLoading(false);
      }
    },
    [client],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await load(() => cancelled);
    })();
    return () => {
      cancelled = true;
    };
  }, [load]);

  // A suggestion carries no genre or cover, so each listing's come from the
  // catalogue. Ask for the ones it does not have (it may be filtered, or on
  // another page), once each; they fill in as they arrive. Until they do, or
  // if they don't, the jacket is plain rather than a guess.
  useEffect(() => {
    if (!books) return;
    const known = new Set([...books.map((book) => book.id), ...tried.current]);
    const missing = missingListingIds(proposals, known);
    if (missing.length === 0) return;
    for (const id of missing) tried.current.add(id);
    // No cancellation: a book that arrives after the suggestions refresh is
    // still the same listing's cover, so it joins the cache either way.
    void fetchListingBooks(
      missing,
      async (bookId) => (await customerClient.getBookDetails({ bookId })).book,
      (id, book) => setFetched((prev) => new Map(prev).set(id, book)),
    );
  }, [books, customerClient, proposals]);

  const inCatalogue = useMemo(
    () => new Map((books ?? []).map((book) => [book.id, book])),
    [books],
  );

  const jacket = (title: string, author: string, id: bigint, eager = false) => {
    // Id 0 is a book from the reference data: no listing, no cover to find.
    const book = id === 0n ? undefined : (inCatalogue.get(id) ?? fetched.get(id));
    return (
      <div>
        <Cover
          src={book?.coverImageUrl ?? ''}
          title={title}
          author={author}
          genre={book?.genre ?? Genre.GENRE_UNSPECIFIED}
          eager={eager}
        />
      </div>
    );
  };

  const act = async (proposal: ReviewProposal, relation: 'same' | 'not_same') => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const isListingPair = proposal.candidateListingId !== 0n;
    try {
      const out = await client.assertIdentity({
        listingId: proposal.listingId,
        candidateKind: isListingPair ? 'listing' : 'ref_work',
        candidateId: isListingPair ? proposal.candidateListingId : proposal.workId,
        relation,
        level: 'work',
        reason: relation === 'same' ? 'review band confirm' : 'review band: not the same',
      });
      if (relation === 'same') {
        // Saving the answer is not the same as grouping: the group check can
        // still refuse it. So read the book page back and say what happened.
        setNotice(
          await sameBookNotice(proposal, out, async (bookId) => {
            const work = await customerClient.getWork({ bookId });
            return work.offers.map((offer) => offer.listingId);
          }),
        );
      } else {
        setNotice({
          text: isListingPair
            ? 'Saved as different books. These two listings won’t be grouped, and the suggestion is gone.'
            : `Saved as different books. This pair won’t be suggested again (${plural(out.suppressedProposals, 'suggestion')} removed).`,
        });
      }
      setLoading(true);
      await load();
    } catch (err) {
      setError(errorText(err, 'Your answer was not saved.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wrap page">
      <h1>Are these the same book?</h1>
      <p className="lead">
        Each pair is a machine suggestion with its evidence. Nothing is linked until a person confirms
        it, and your answer is kept.
      </p>
      {/* One live region that is always present, so each change is announced. */}
      <div role="status" className="review-status">
        {loading && <p>{proposals.length > 0 ? 'Refreshing' : 'Loading suggestions'}</p>}
        {notice && (
          <div className="message btn-row">
            {notice.text}
            {notice.bookId && (
              <Link className="btn btn-text" to={{ view: 'work', id: notice.bookId }}>
                See the book page
              </Link>
            )}
          </div>
        )}
        {!loading && !error && !enabled && (
          <p className="message">Suggestions are turned off right now, so there is nothing to review.</p>
        )}
        {!loading && !error && enabled && proposals.length === 0 && (
          <p className="message">
            Nothing to review. A listing without an ISBN stays a separate book until there is evidence
            for a match.
          </p>
        )}
      </div>
      {error && (
        <div className="message message-bad btn-row" role="alert">
          {error}
          <button
            type="button"
            className="btn btn-text"
            onClick={() => {
              setLoading(true);
              void load();
            }}
          >
            Load again
          </button>
        </div>
      )}
      <ul className="proposals">
        {proposals.map((p, index) => {
          const bands = parseBands(p.bandsJson);
          const isListingPair = p.candidateListingId !== 0n;
          const other = isListingPair
            ? { title: p.candidateListingTitle, author: p.candidateListingAuthor }
            : { title: p.workTitle, author: '' };
          const workVeto = vetoText(bands.work_veto);
          const editionVeto = vetoText(bands.edition_veto);
          return (
            <li key={p.evidenceId.toString()} className="card proposal">
              <div className="proposal-books" aria-hidden="true">
                {jacket(p.listingTitle, p.listingAuthor, p.listingId, index === 0)}
                {jacket(other.title, other.author, p.candidateListingId, index === 0)}
              </div>
              <div>
                <dl className="proposal-pair">
                  <div>
                    <dt>Listing</dt>
                    <dd>
                      <h2>{p.listingTitle}</h2>
                      {p.listingAuthor}
                    </dd>
                  </div>
                  <div>
                    <dt>{isListingPair ? 'Another listing' : 'Book in the catalogue'}</dt>
                    <dd>
                      <h2>{other.title}</h2>
                      {other.author}
                    </dd>
                  </div>
                </dl>
                <p className="quiet">Match score {p.score.toFixed(2)}</p>
                <EvidenceList
                  evidence={toEvidence([
                    ['Identifier', bands.identifier_band],
                    ['Title', bands.title_band],
                    ['Author', bands.author_band],
                    ['Year', bands.year_band],
                    ['Publisher', bands.publisher_band],
                    ['Language', bands.language_band],
                    ['Pages', bands.pages_band],
                  ])}
                />
                {workVeto && (
                  <p className="is-bad">
                    <b>Against the same book:</b> {workVeto}
                  </p>
                )}
                {editionVeto && (
                  <p className="is-bad">
                    <b>Against the same edition:</b> {editionVeto}
                  </p>
                )}
                <div className="btn-row">
                  <button
                    type="button"
                    className="btn btn-go"
                    disabled={busy}
                    onClick={() => act(p, 'same')}
                    aria-label={`Yes, same book: ${p.listingTitle} and ${other.title}`}
                  >
                    Yes, same book
                  </button>
                  <button
                    type="button"
                    className="btn btn-line"
                    disabled={busy}
                    onClick={() => act(p, 'not_same')}
                    aria-label={`No, different books: ${p.listingTitle} and ${other.title}`}
                  >
                    No, different books
                  </button>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export default ReviewBand;
