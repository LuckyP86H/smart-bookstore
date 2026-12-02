import { useCallback, useEffect, useState } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import type { createCustomerClient } from '../api/client';
import type { GetWorkResponse, WorkOffer } from '../gen/bookstore_pb';
import ReversibilityDemo from './ReversibilityDemo';
import './WorkPage.css';
import './synthetic-badge.css';

// The completed work page (P4 PR 6, plan §8 / §9 Step 7), over FULL
// derived membership. What PR 3 shipped as a read-only skeleton is
// completed here:
//   * TWO-AXIS TRUST (§8): the work's aggregated rating (axis 1) is
//     displayed in its own section, structurally separate from each
//     offer's seller signals (axis 2: that listing's own rating with
//     its own denominator, its total_sold, its stock). The schema
//     conflated them (books.average_rating is per-listing); the page
//     un-conflates them and never blends the denominators.
//   * MERGED VERIFIED REVIEWS with exact denominators: the merged set
//     shows every review with store attribution, an edition receipt
//     (the edition it was written about, via its listing's current
//     link), a verified-purchase badge when the sales ledger backs
//     it, and the aggregates always state their counts — the
//     all-reviews aggregate AND the verified subset's.
//   * BUY FROM ANY OFFER: every offer row buys its own listing, not
//     just the first.
//   * Born-identified entry point (§3.8): "create a shelf/bundle from
//     these offers" records the derivation at birth.
//   * The GATED reversibility demo renders only when the Worker says
//     demo_enabled (WORK_DEMO_ENABLED); the RPCs refuse server-side
//     regardless.
//
// Disclosure (§4.4): synthetic listings are demo data. The page banners
// them at the top and badges each synthetic offer/review; demo reviews
// are never presented as real social proof without the label.

type CustomerClient = ReturnType<typeof createCustomerClient>;

interface WorkPageProps {
  client: CustomerClient;
  bookId: bigint;
  onBack: () => void;
  onShowCreation?: (creationId: bigint) => void;
  /** The reversibility demo is merchants only (the server enforces it). */
  isMerchant?: boolean;
}

function WorkPage({ client, bookId, onBack, onShowCreation, isMerchant = false }: WorkPageProps) {
  const [work, setWork] = useState<GetWorkResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [buyMessage, setBuyMessage] = useState<string | null>(null);
  const [shelfTitle, setShelfTitle] = useState('');
  const [shelfKind, setShelfKind] = useState('shelf');
  const [shelfMessage, setShelfMessage] = useState<string | null>(null);
  const [creatingShelf, setCreatingShelf] = useState(false);

  const reload = useCallback(() => setReloadTick((t) => t + 1), []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await client.getWork({ bookId });
        if (!cancelled) {
          setWork(response);
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ConnectError && err.code === Code.NotFound) {
          setError('This book is not linked to a work page yet.');
        } else {
          setError(err instanceof Error ? err.message : 'Failed to load the work page');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, bookId, reloadTick]);

  const buyOffer = async (offer: WorkOffer) => {
    setBuyMessage(null);
    try {
      await client.purchaseBook({ bookId: offer.listingId, quantity: 1 });
      setBuyMessage(
        `Purchased "${work?.title}" from ${offer.storeName} for $${offer.price.toFixed(2)}.`,
      );
      reload();
    } catch (err) {
      setBuyMessage(err instanceof Error ? err.message : 'Purchase failed');
    }
  };

  const createShelf = async () => {
    if (!work || shelfTitle.trim() === '' || creatingShelf) return;
    setCreatingShelf(true);
    setShelfMessage(null);
    try {
      const response = await client.createCreation({
        kind: shelfKind,
        title: shelfTitle.trim(),
        listingIds: work.offers.map((o) => o.listingId),
      });
      if (response.creation) {
        setShelfMessage(
          `Created "${response.creation.title}" — its derivation (these ${response.creation.memberCount} listings, by ${response.creation.createdBy}) is recorded on its page.`,
        );
        if (onShowCreation) {
          onShowCreation(response.creation.id);
        }
      }
    } catch (err) {
      setShelfMessage(err instanceof Error ? err.message : 'Could not create the shelf');
    } finally {
      setCreatingShelf(false);
    }
  };

  return (
    <div className="work-page">
      <button className="work-back" onClick={onBack}>
        ← Back to books
      </button>

      {error && <p className="error">{error}</p>}
      {!work && !error && <p>Loading work…</p>}

      {work && (
        <>
          <h2 className="work-title">{work.title}</h2>
          {work.authorDisplay && <p className="work-author">by {work.authorDisplay}</p>}

          {work.hasSyntheticListings && (
            <p className="work-synthetic-banner">
              ⚠️ Demo data: some listings on this page are synthetic fixtures, not real
              inventory.
            </p>
          )}

          {work.summaryEn && <p className="work-summary">{work.summaryEn}</p>}
          {work.summaryZh && <p className="work-summary">{work.summaryZh}</p>}

          {work.categories.length > 0 && (
            <div className="work-categories">
              {work.categories.map((category) => (
                <span key={category} className="work-category-chip">
                  {category}
                </span>
              ))}
            </div>
          )}

          {/* AXIS 1 — the work's own aggregated rating, over the merged
              review set, always with exact denominators (§8). */}
          <section className="work-trust-axis work-trust-work">
            <h3>Work rating — all stores combined</h3>
            <p className="work-aggregates">
              {work.reviewCount} review{work.reviewCount === 1 ? '' : 's'}
              {work.reviewCount > 0
                ? ` · average ${work.meanRating.toFixed(1)} across those ${work.reviewCount}`
                : ' · no average yet'}
              {work.reviews.some((entry) => entry.isSynthetic) &&
                ' · includes demo reviews (badged below)'}
            </p>
            <p className="work-aggregates">
              {work.verifiedReviewCount} verified purchase
              {work.verifiedReviewCount === 1 ? '' : 's'}
              {work.verifiedReviewCount > 0
                ? ` · average ${work.verifiedMeanRating.toFixed(1)} across those ${work.verifiedReviewCount}`
                : ''}
            </p>
            {work.offers.length > 0 && (
              <p className="work-aggregates">
                {work.offers.length} offer{work.offers.length === 1 ? '' : 's'} · prices
                from ${work.minPrice.toFixed(2)} to ${work.maxPrice.toFixed(2)}
              </p>
            )}
          </section>

          <h3>Editions</h3>
          {work.editions.length === 0 ? (
            <p className="work-empty">No catalogue editions recorded for this work yet.</p>
          ) : (
            <ul className="work-editions">
              {work.editions.map((edition) => (
                <li key={edition.editionId.toString()}>
                  <span className="work-edition-title">{edition.title}</span>
                  {edition.publisher && <> · {edition.publisher}</>}
                  {edition.publishYear > 0 && <> · {edition.publishYear}</>}
                  {edition.language && <> · {edition.language}</>}
                  {edition.pageCount > 0 && <> · {edition.pageCount} pages</>}
                  {edition.isbn13 && <> · ISBN {edition.isbn13}</>}
                </li>
              ))}
            </ul>
          )}

          {/* AXIS 2 — each offer's seller signals: that listing's own
              rating (with its own denominator), its own sales and
              stock. Kept in this section, never merged into axis 1. */}
          <section className="work-trust-axis work-trust-sellers">
            <h3>Offers — seller signals per store</h3>
            {buyMessage && <p className="work-buy-message">{buyMessage}</p>}
            {work.offers.length === 0 ? (
              <p className="work-empty">No stores currently list this work.</p>
            ) : (
              <ul className="work-offers">
                {work.offers.map((offer) => (
                  <li key={offer.listingId.toString()} className="work-offer">
                    <span className="work-offer-store">{offer.storeName}</span>
                    <span className="work-offer-price">${offer.price.toFixed(2)}</span>
                    <span>
                      {offer.stockQuantity > 0
                        ? `${offer.stockQuantity} in stock`
                        : 'out of stock'}
                    </span>
                    {offer.reviewCount > 0 ? (
                      <span>
                        ★ {offer.averageRating.toFixed(1)} from {offer.reviewCount}{' '}
                        review{offer.reviewCount === 1 ? '' : 's'} of this listing
                      </span>
                    ) : (
                      <span>no reviews of this listing yet</span>
                    )}
                    {offer.totalSold > 0 && <span>{offer.totalSold} sold</span>}
                    {offer.isbn && <span>ISBN {offer.isbn}</span>}
                    {offer.isSynthetic && (
                      <span className="synthetic-badge">Demo data</span>
                    )}
                    <button
                      className="work-offer-buy"
                      onClick={() => buyOffer(offer)}
                      disabled={offer.stockQuantity <= 0}
                    >
                      {offer.stockQuantity > 0
                        ? `Buy from ${offer.storeName}`
                        : 'Out of stock'}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <h3>Reviews — merged across stores ({work.reviewCount})</h3>
          {work.reviews.length === 0 ? (
            <p className="work-empty">No reviews yet.</p>
          ) : (
            <ul className="work-reviews">
              {work.reviews.map((entry) => {
                // Edition receipt (§8): the review names the edition
                // it was written about — served per review from its
                // listing's current link, with the page's editions
                // list as the fallback rendering source.
                const edition = work.editions.find(
                  (e) => e.editionId === entry.editionId,
                );
                const receiptTitle = entry.editionTitle || edition?.title;
                const receiptPublisher = entry.editionPublisher || edition?.publisher;
                const receiptYear = entry.editionYear || edition?.publishYear || 0;
                const receiptIsbn = entry.editionIsbn13 || edition?.isbn13;
                return (
                  <li key={entry.review?.id.toString()} className="work-review">
                    <span className="work-review-rating">
                      ★ {entry.review?.rating ?? 0}
                    </span>
                    <span className="work-review-text">{entry.review?.reviewText}</span>
                    <span className="work-review-meta">
                      — {entry.review?.customerName} · via {entry.storeName}
                      {receiptTitle && (
                        <>
                          {' '}
                          · edition “{receiptTitle}”
                          {receiptPublisher && <> ({receiptPublisher}</>}
                          {receiptPublisher && receiptYear > 0 && <>, {receiptYear}</>}
                          {receiptPublisher && <>)</>}
                          {!receiptPublisher && receiptYear > 0 && <> ({receiptYear})</>}
                          {receiptIsbn && <> · ISBN {receiptIsbn}</>}
                        </>
                      )}
                    </span>
                    {entry.verifiedPurchase && (
                      <span className="verified-badge">Verified purchase</span>
                    )}
                    {entry.isSynthetic && (
                      <span className="synthetic-badge">Demo data</span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {work.offers.length > 0 && (
            <section className="work-create-shelf">
              <h3>Save these offers as a shelf or bundle</h3>
              <p className="work-empty">
                The creation records its derivation at birth — these{' '}
                {work.offers.length} listings, by you, now — and that record is its
                identity (§3.8).
              </p>
              <div className="work-create-row">
                <select
                  value={shelfKind}
                  onChange={(e) => setShelfKind(e.target.value)}
                  aria-label="Kind"
                >
                  <option value="shelf">Shelf</option>
                  <option value="bundle">Bundle</option>
                  <option value="reading_list">Reading list</option>
                  <option value="derived_entry">Derived entry</option>
                </select>
                <input
                  type="text"
                  placeholder="Title, e.g. Three editions of Effective Java"
                  value={shelfTitle}
                  onChange={(e) => setShelfTitle(e.target.value)}
                />
                <button
                  onClick={createShelf}
                  disabled={shelfTitle.trim() === '' || creatingShelf}
                >
                  Create
                </button>
              </div>
              {shelfMessage && <p className="work-buy-message">{shelfMessage}</p>}
            </section>
          )}

          {work.demoEnabled && isMerchant && (
            <ReversibilityDemo client={client} work={work} onChanged={reload} />
          )}
        </>
      )}
    </div>
  );
}

export default WorkPage;
