import { useState } from 'react';
import type { createCustomerClient } from '../api/client';
import type {
  DemoRejoinWorkResponse,
  DemoSplitWorkResponse,
  GetWorkResponse,
  WorkSnapshot,
} from '../gen/bookstore_pb';
import { errorText } from '../lib/errors';
import './ReversibilityDemo.css';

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

type Row = [label: string, snapshot: WorkSnapshot | undefined];

function Snapshots({ caption, rows, assertions }: { caption: string; rows: Row[]; assertions: number }) {
  return (
    <div className="snapshots" role="status">
      <table>
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Book page</th>
            <th scope="col">Reviews</th>
            <th scope="col">Average</th>
            <th scope="col">Verified</th>
            <th scope="col">Offers</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(
            ([label, s]) =>
              s && (
                <tr key={label}>
                  <th scope="row">{label}</th>
                  <td>{s.reviewCount}</td>
                  <td>{s.reviewCount > 0 ? s.meanRating.toFixed(1) : 'None'}</td>
                  <td>{s.verifiedReviewCount}</td>
                  <td>{s.offerCount}</td>
                </tr>
              ),
          )}
        </tbody>
      </table>
      <p>
        Assertions naming this listing: <b>{assertions}</b> (unchanged)
      </p>
    </div>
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
      setMessage(errorText(err, 'The split failed.'));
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
      setMessage(errorText(err, 'The rejoin failed.'));
    } finally {
      setBusy(false);
    }
  };

  const isSplit = split !== null && rejoined === null;

  return (
    <section className="reversibility">
      <h2>Reversibility demo</h2>
      <p>
        Demo only, turned on by the operator. Splitting rewrites the derived links and adds a receipt.
        Reviews stay with their listings, and assertions are never touched: watch the count.
      </p>
      <div className="reversibility-row">
        <label className="field">
          Listing to split off
          <select value={pick} onChange={(e) => setPick(e.target.value)} disabled={isSplit}>
            {/* Once split off, the listing is no longer among this work's offers. */}
            {isSplit && !work.offers.some((offer) => offer.listingId.toString() === pick) && (
              <option value={pick}>{pick}, split off</option>
            )}
            {work.offers.map((offer) => (
              <option key={offer.listingId.toString()} value={offer.listingId.toString()}>
                {offer.listingId.toString()}, {offer.storeName}, ${offer.price.toFixed(2)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="btn btn-line"
          onClick={doSplit}
          disabled={busy || pick === '' || isSplit}
        >
          Split this listing off
        </button>
        <button
          type="button"
          className="btn btn-line"
          onClick={doRejoin}
          disabled={busy || splitListing === null || rejoined !== null}
        >
          Rejoin it
        </button>
      </div>
      {message && (
        <p className="field-error" role="alert">
          {message}
        </p>
      )}
      {split && (
        <Snapshots
          caption="Split"
          rows={[
            ['This one, before', split.before],
            ['This one, after', split.after],
            ['The split-off one', split.splitWork],
          ]}
          assertions={split.assertionsCount}
        />
      )}
      {rejoined && (
        <Snapshots
          caption="Rejoined"
          rows={[
            ['This one, before', rejoined.before],
            ['This one, merged again', rejoined.after],
          ]}
          assertions={rejoined.assertionsCount}
        />
      )}
    </section>
  );
}

export default ReversibilityDemo;
