import { useState } from 'react';
import type { createCustomerClient } from '../api/client';
import type {
  DemoRejoinWorkResponse,
  DemoSplitWorkResponse,
  GetWorkResponse,
  WorkSnapshot,
} from '../gen/bookstore_pb';
import './WorkPage.css';

// The GATED reversibility demo (plan §9 Step 7, PR 6). This surface
// renders ONLY when GetWork reports demo_enabled (the Worker's
// WORK_DEMO_ENABLED gate); the split/rejoin RPCs refuse server-side
// whenever the gate is off, and even when it is on they only move
// synthetic fixture listings that carry no assertions. The demo
// rewrites listing_links (derived state) with group_split /
// group_merge receipts — reviews stay attached to their listings and
// un-merge / re-merge through the current link, and the assertions
// count shown below must never change (§15 gate).

type CustomerClient = ReturnType<typeof createCustomerClient>;

interface ReversibilityDemoProps {
  client: CustomerClient;
  work: GetWorkResponse;
  onChanged: () => void;
}

function snapshotLine(label: string, s: WorkSnapshot | undefined) {
  if (!s) return null;
  return (
    <li>
      {label}: {s.reviewCount} review{s.reviewCount === 1 ? '' : 's'}
      {s.reviewCount > 0 ? ` · average ${s.meanRating.toFixed(1)}` : ''} ·{' '}
      {s.verifiedReviewCount} verified · {s.offerCount} offer
      {s.offerCount === 1 ? '' : 's'}
    </li>
  );
}

function ReversibilityDemo({ client, work, onChanged }: ReversibilityDemoProps) {
  const [pick, setPick] = useState<string>(
    work.offers.length > 1 ? work.offers[work.offers.length - 1].listingId.toString() : '',
  );
  const [split, setSplit] = useState<DemoSplitWorkResponse | null>(null);
  const [rejoined, setRejoined] = useState<DemoRejoinWorkResponse | null>(null);
  const [splitListing, setSplitListing] = useState<bigint | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const doSplit = async () => {
    if (pick === '') return;
    setBusy(true);
    setMessage(null);
    try {
      const listingId = BigInt(pick);
      const response = await client.demoSplitWork({
        workId: work.workId,
        listingIds: [listingId],
      });
      setSplit(response);
      setSplitListing(listingId);
      setRejoined(null);
      onChanged();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Split failed');
    } finally {
      setBusy(false);
    }
  };

  const doRejoin = async () => {
    if (splitListing === null) return;
    setBusy(true);
    setMessage(null);
    try {
      const response = await client.demoRejoinWork({
        workId: work.workId,
        listingIds: [splitListing],
      });
      setRejoined(response);
      onChanged();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Rejoin failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="work-demo">
      <h3>Reversibility demo — split this fixture work</h3>
      <p className="work-empty">
        Demo only (enabled by the operator): splitting rewrites the derived links and
        appends a receipt; reviews stay attached to their listings and un-merge through
        the current link. Assertions are never touched — watch the count.
      </p>
      <div className="work-create-row">
        <select
          value={pick}
          onChange={(e) => setPick(e.target.value)}
          aria-label="Listing to split off"
          disabled={split !== null && rejoined === null}
        >
          {work.offers.map((offer) => (
            <option key={offer.listingId.toString()} value={offer.listingId.toString()}>
              Listing {offer.listingId.toString()} · {offer.storeName} · $
              {offer.price.toFixed(2)}
            </option>
          ))}
        </select>
        <button onClick={doSplit} disabled={busy || pick === '' || (split !== null && rejoined === null)}>
          Split this listing off
        </button>
        <button onClick={doRejoin} disabled={busy || splitListing === null || rejoined !== null}>
          Rejoin it
        </button>
      </div>
      {message && <p className="error">{message}</p>}
      {split && (
        <ul className="work-demo-results">
          {snapshotLine('Before split — this work', split.before)}
          {snapshotLine('After split — this work', split.after)}
          {snapshotLine('After split — the split-off work', split.splitWork)}
          <li>Assertions naming the split listing: {split.assertionsCount} (unchanged)</li>
        </ul>
      )}
      {rejoined && (
        <ul className="work-demo-results">
          {snapshotLine('Before rejoin — this work', rejoined.before)}
          {snapshotLine('After rejoin — this work (merged again)', rejoined.after)}
          <li>Assertions naming the rejoined listing: {rejoined.assertionsCount} (unchanged)</li>
        </ul>
      )}
    </section>
  );
}

export default ReversibilityDemo;
