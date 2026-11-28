import { useCallback, useEffect, useState } from 'react';
import type { createMerchantClient } from '../api/client';
import type { ReviewProposal } from '../gen/bookstore_pb';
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

interface ReviewBandProps {
  client: MerchantClient;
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

function ReviewBand({ client }: ReviewBandProps) {
  const [proposals, setProposals] = useState<ReviewProposal[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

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
        setError(err instanceof Error ? err.message : 'Failed to load the review band');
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

  const act = async (proposal: ReviewProposal, relation: 'same' | 'not_same') => {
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
            ? `Recorded as the same book — the residue grouping re-ran (listing ${out.linkStatus}).`
            : 'Recorded as not the same — these two listings will not be grouped, and the proposal is removed.',
        );
      } else {
        setNotice(
          relation === 'same'
            ? `Confirmed: listing linked (${out.linkStatus}).`
            : `Recorded as not the same — this proposal is suppressed from now on (${out.suppressedProposals} suppressed).`,
        );
      }
      setLoading(true);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Assertion failed');
    }
  };

  return (
    <div className="review-band">
      <h2>Review band — proposed identity links</h2>
      <p className="review-band-intro">
        Every proposal below is a machine suggestion with its evidence shown. Nothing here links
        automatically: a person confirms or rejects each one, and the decision is stored as an
        assertion the derivation must respect.
      </p>
      {loading && <p>Loading proposals…</p>}
      {error && <p className="error">{error}</p>}
      {notice && <p className="review-band-notice">{notice}</p>}
      {!loading && !enabled && (
        <p>Identity serving is currently disabled, so the band is empty.</p>
      )}
      {!loading && enabled && proposals.length === 0 && (
        <p>No proposals waiting. ISBN-less listings rest as their own works until evidence proposes a link.</p>
      )}
      <ul className="review-proposals">
        {proposals.map((p) => {
          const bands = parseBands(p.bandsJson);
          return (
            <li key={p.evidenceId.toString()} className="review-proposal">
              <div className="review-proposal-head">
                <strong>{p.listingTitle}</strong>
                {p.listingAuthor && <> by {p.listingAuthor}</>}
                {p.candidateListingId !== 0n ? (
                  <>
                    {' → possibly the same book as listing: '}
                    <strong>{p.candidateListingTitle}</strong>
                    {p.candidateListingAuthor && <> by {p.candidateListingAuthor}</>}
                  </>
                ) : (
                  <>
                    {' → proposed work: '}
                    <strong>{p.workTitle}</strong>
                  </>
                )}
                {' · score '}
                {p.score.toFixed(2)}
              </div>
              <div className="review-evidence">
                Evidence bands: identifier {bands.identifier_band ?? '—'} · title{' '}
                {bands.title_band ?? '—'} · author {bands.author_band ?? '—'} · year{' '}
                {bands.year_band ?? '—'} · publisher {bands.publisher_band ?? '—'} · language{' '}
                {bands.language_band ?? '—'} · pages {bands.pages_band ?? '—'}
                {(bands.work_veto?.length ?? 0) > 0 && (
                  <> · work veto: {bands.work_veto?.join(', ')}</>
                )}
                {(bands.edition_veto?.length ?? 0) > 0 && (
                  <> · edition veto: {bands.edition_veto?.join(', ')}</>
                )}
              </div>
              <div className="review-actions">
                <button onClick={() => act(p, 'same')}>Confirm — same work</button>
                <button onClick={() => act(p, 'not_same')}>Not the same</button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export default ReviewBand;
