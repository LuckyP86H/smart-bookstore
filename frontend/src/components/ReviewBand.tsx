import { useCallback, useEffect, useState } from 'react';
import type { createCustomerClient, createMerchantClient } from '../api/client';
import type { Book, ReviewProposal } from '../gen/bookstore_pb';
import { Genre } from '../gen/bookstore_pb';
import { errorText } from '../lib/errors';
import { toEvidence, vetoText } from '../lib/evidence';
import { plural } from '../lib/format';
import { usePageTitle } from '../lib/usePageTitle';
import EvidenceList from './EvidenceList';
import { Cover } from './Jacket';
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

/** The listings a suggestion is about. A book from the reference data is not one. */
const listingIds = (p: ReviewProposal) =>
  p.candidateListingId !== 0n ? [p.listingId, p.candidateListingId] : [p.listingId];

function ReviewBand({ client, customerClient, books }: ReviewBandProps) {
  usePageTitle('Review band');
  const [proposals, setProposals] = useState<ReviewProposal[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [fetched, setFetched] = useState<ReadonlyMap<bigint, Book>>(new Map());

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
  // catalogue. Ask for the ones it does not have (it may be filtered). Until
  // they arrive, or if they don't, the jacket is plain rather than a guess.
  useEffect(() => {
    if (!books) return;
    const inCatalogue = new Set(books.map((book) => book.id));
    const missing = new Set(proposals.flatMap(listingIds).filter((id) => !inCatalogue.has(id)));
    if (missing.size === 0) return;
    let cancelled = false;
    (async () => {
      const found = await Promise.all(
        [...missing].map((bookId) =>
          customerClient.getBookDetails({ bookId }).then(
            (response) => response.book,
            () => undefined,
          ),
        ),
      );
      if (cancelled) return;
      setFetched(new Map(found.flatMap((book) => (book ? [[book.id, book]] : []))));
    })();
    return () => {
      cancelled = true;
    };
  }, [books, customerClient, proposals]);

  const jacket = (title: string, author: string, id: bigint) => {
    const book = books?.find((b) => b.id === id) ?? fetched.get(id);
    return (
      <div>
        <Cover
          src={book?.coverImageUrl ?? ''}
          title={title}
          author={author}
          genre={book?.genre ?? Genre.GENRE_UNSPECIFIED}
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
      if (isListingPair) {
        setNotice(
          relation === 'same'
            ? `Saved as the same book. The listings were grouped again (listing ${out.linkStatus}).`
            : 'Saved as different books. These two listings won’t be grouped, and the suggestion is gone.',
        );
      } else {
        setNotice(
          relation === 'same'
            ? `Saved as the same book. The listing is linked (${out.linkStatus}).`
            : `Saved as different books. This pair won’t be suggested again (${plural(out.suppressedProposals, 'suggestion')} removed).`,
        );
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
        {notice && <p className="message">{notice}</p>}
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
        {proposals.map((p) => {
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
                {jacket(p.listingTitle, p.listingAuthor, p.listingId)}
                {jacket(other.title, other.author, p.candidateListingId)}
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
