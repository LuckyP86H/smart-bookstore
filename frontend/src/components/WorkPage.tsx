import { useCallback, useEffect, useState } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import type { createCustomerClient } from '../api/client';
import type { GetWorkResponse, WorkOffer } from '../gen/bookstore_pb';
import { Genre } from '../gen/bookstore_pb';
import type { Book } from '../gen/bookstore_pb';
import { errorText } from '../lib/errors';
import { capital, kindLabel, languageName, plural } from '../lib/format';
import { genreLabel, genreSlug } from '../lib/genres';
import { settleBook } from '../lib/openBook';
import Link from './Link';
import type { Filters } from '../lib/route';
import { usePageTitle } from '../lib/usePageTitle';
import BuyDialog from './BuyDialog';
import { Cover } from './Jacket';
import ReversibilityDemo from './ReversibilityDemo';
import Stars from './Stars';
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

const KINDS = ['shelf', 'bundle', 'reading_list', 'derived_entry'];

interface WorkPageProps {
  client: CustomerClient;
  bookId: bigint;
  /** The listing this page was opened from, when the catalogue has it. */
  book?: Book;
  /** Restored by "Back to books". */
  filters: Filters;
  onBought: () => void;
  onShowCreation: (creationId: bigint) => void;
  /** The reversibility demo is merchants only (the server enforces it). */
  isMerchant?: boolean;
}

// Reference data can list dozens of subjects, enough to push the offers
// off the screen.
const FEW_SUBJECTS = 8;

function WorkPage({
  client,
  bookId,
  book: listedBook,
  filters,
  onBought,
  onShowCreation,
  isMerchant = false,
}: WorkPageProps) {
  const [work, setWork] = useState<GetWorkResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [buying, setBuying] = useState<WorkOffer | null>(null);
  const [shelfTitle, setShelfTitle] = useState('');
  const [shelfKind, setShelfKind] = useState('shelf');
  const [shelfMessage, setShelfMessage] = useState<string | null>(null);
  const [creatingShelf, setCreatingShelf] = useState(false);
  const [allSubjects, setAllSubjects] = useState(false);
  const [fetchedBook, setFetchedBook] = useState<Book | null>(null);
  const book = listedBook ?? fetchedBook;
  usePageTitle(work?.title ?? book?.title ?? 'Book');

  // GetWork carries no cover or genre. The catalogue usually has them; from a
  // shared link it may not, so ask once. Without them a plain jacket is drawn.
  const known = book !== null;
  useEffect(() => {
    if (known) return;
    let cancelled = false;
    client.getBookDetails({ bookId }).then(
      (response) => {
        if (!cancelled) setFetchedBook(response.book ?? null);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [client, bookId, known]);

  const reload = useCallback(() => setReloadTick((t) => t + 1), []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await client.getWork({ bookId });
        if (cancelled) return;
        const show = () => {
          setWork(response);
          setError(null);
        };
        if (reloadTick === 0) settleBook(show);
        else show();
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ConnectError && err.code === Code.NotFound) {
          setError('This book is not linked to a work page yet.');
        } else {
          setError(errorText(err, 'The page could not be loaded.'));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, bookId, reloadTick]);

  const buyOffer = async (offer: WorkOffer) => {
    await client.purchaseBook({ bookId: offer.listingId, quantity: 1 });
    reload();
    onBought();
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
        onShowCreation(response.creation.id);
      }
    } catch (err) {
      setShelfMessage(errorText(err, 'It could not be saved.'));
    } finally {
      setCreatingShelf(false);
    }
  };

  const back = (
    <Link className="back-link" to={{ view: 'books', filters }}>
      Back to books
    </Link>
  );

  // The catalogue already knows the cover, title and author, so they are here
  // at once, in the same places the finished page has them.
  if (!work && !error && book) {
    return (
      <article aria-busy="true">
        <div className="niche">
          <div className="wrap work-hero">
            {back}
            <div className="work-cover">
              <Cover src={book.coverImageUrl} title={book.title} author={book.author} genre={book.genre} eager />
            </div>
            <div className="work-heading">
              <h1>{book.title}</h1>
              {book.author && <p className="work-author">{book.author}</p>}
            </div>
            <div className="work-about">
              <p role="status">Loading the book</p>
            </div>
          </div>
        </div>
        <div className="board" />
      </article>
    );
  }

  if (!work) {
    return (
      <div className="wrap page">
        {back}
        {error ? (
          <>
            <h1>This page didn’t load</h1>
            <p className="lead" role="alert">
              {error}
            </p>
          </>
        ) : (
          <p role="status">Loading the book</p>
        )}
      </div>
    );
  }

  const genre = book?.genre ?? Genre.GENRE_UNSPECIFIED;
  const hasDemoReviews = work.reviews.some((entry) => entry.isSynthetic);

  return (
    <article>
      <div className="niche">
        <div className="wrap work-hero">
          {back}
          <div className="work-cover">
            <Cover
              src={book?.coverImageUrl ?? ''}
              title={work.title}
              author={work.authorDisplay}
              genre={genre}
              eager
            />
          </div>
          <div className="work-heading">
            <h1>{work.title}</h1>
            {work.authorDisplay && <p className="work-author">{work.authorDisplay}</p>}
          </div>
          <div className="work-about">
            {work.summaryEn && <p>{work.summaryEn}</p>}
            {work.summaryZh && <p lang="zh">{work.summaryZh}</p>}
            {(genre !== Genre.GENRE_UNSPECIFIED || work.categories.length > 0) && (
              <ul className="work-categories">
                {genre !== Genre.GENRE_UNSPECIFIED && (
                  <li className={`work-genre cloth-${genreSlug(genre)}`}>{genreLabel(genre)}</li>
                )}
                {work.categories.slice(0, allSubjects ? undefined : FEW_SUBJECTS).map((category) => (
                  <li key={category}>{category}</li>
                ))}
              </ul>
            )}
            {work.categories.length > FEW_SUBJECTS && (
              <button
                type="button"
                className="btn btn-text work-more"
                aria-expanded={allSubjects}
                onClick={() => setAllSubjects(!allSubjects)}
              >
                {allSubjects ? 'Show fewer subjects' : `Show all ${work.categories.length} subjects`}
              </button>
            )}
          </div>

          {/* AXIS 1: the work's own aggregated rating, over the merged
              review set, always with exact denominators (§8). */}
          <section className="work-rating" aria-label="Rating across every store">
            <dl>
              <div>
                <dt className="work-score">
                  {work.reviewCount > 0 ? (
                    <>
                      {work.meanRating.toFixed(1)} <Stars rating={work.meanRating} size={19} />
                    </>
                  ) : (
                    'No rating yet'
                  )}
                </dt>
                <dd>
                  {work.reviewCount > 0
                    ? `Average of ${plural(work.reviewCount, 'review')} from every store`
                    : 'No reviews from any store'}
                  {hasDemoReviews && ', demo reviews included'}
                </dd>
              </div>
              <div>
                <dt>
                  {work.verifiedReviewCount > 0 ? (
                    <>
                      {work.verifiedMeanRating.toFixed(1)} <Stars rating={work.verifiedMeanRating} size={16} />
                    </>
                  ) : (
                    '0 verified'
                  )}
                </dt>
                <dd>
                  {work.verifiedReviewCount > 0
                    ? `Average of ${plural(work.verifiedReviewCount, 'verified purchase')}`
                    : 'No verified purchases among the reviews'}
                </dd>
              </div>
              {work.offers.length > 0 && (
                <div>
                  <dt>
                    ${work.minPrice.toFixed(2)}
                    {work.maxPrice > work.minPrice && ` to $${work.maxPrice.toFixed(2)}`}
                  </dt>
                  <dd>{plural(work.offers.length, 'offer')}</dd>
                </div>
              )}
            </dl>
          </section>
        </div>
      </div>
      <div className="board" />

      {work.hasSyntheticListings && (
        <div className="demo-notice">
          <p className="wrap">
            <b>Demo data.</b> Some listings on this page are synthetic fixtures, not real inventory.
          </p>
        </div>
      )}

      <div className="wrap columns">
        <div>
          {error && (
            <p className="message message-bad" role="alert">
              {error} What you see may be out of date.
            </p>
          )}

          {/* AXIS 2: each offer's seller signals, that listing's own rating
              (with its own denominator), its own sales and stock. Kept in
              this section, never merged into axis 1. */}
          <section>
            <h2>Offers by store</h2>
            {work.offers.length === 0 ? (
              <p className="quiet">No store lists this book right now.</p>
            ) : (
              <ul>
                {work.offers.map((offer) => (
                  <li key={offer.listingId.toString()} className="offer">
                    <span className="offer-price">${offer.price.toFixed(2)}</span>
                    <div className="offer-text">
                      <div className="offer-store">
                        <h3>{offer.storeName}</h3>
                        {offer.isSynthetic && <span className="synthetic-badge">Demo data</span>}
                      </div>
                      <p>
                        {offer.stockQuantity > 0 ? (
                          <span className={offer.stockQuantity <= 3 ? 'is-warn' : 'is-ok'}>
                            {offer.stockQuantity} in stock
                          </span>
                        ) : (
                          <span className="is-bad">Out of stock</span>
                        )}
                        {offer.reviewCount > 0
                          ? `, this listing rated ${offer.averageRating.toFixed(1)} from ${plural(offer.reviewCount, 'review')}`
                          : ', no reviews of this listing yet'}
                        {offer.totalSold > 0 && `, ${offer.totalSold} sold`}
                      </p>
                      {offer.isbn && <p className="quiet">ISBN {offer.isbn}</p>}
                    </div>
                    <button
                      type="button"
                      className="btn btn-buy"
                      onClick={() => setBuying(offer)}
                      disabled={offer.stockQuantity <= 0}
                      aria-label={
                        offer.stockQuantity > 0
                          ? `Buy from ${offer.storeName} for $${offer.price.toFixed(2)}`
                          : `Out of stock at ${offer.storeName}`
                      }
                    >
                      {offer.stockQuantity > 0 ? 'Buy' : 'Out of stock'}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section>
            <h2>Reviews from every store ({work.reviewCount})</h2>
            {work.reviews.length === 0 ? (
              <p className="quiet">No one has reviewed this book yet.</p>
            ) : (
              <ul>
                {work.reviews.map((entry) => {
                  // Edition receipt (§8): the review names the edition
                  // it was written about — served per review from its
                  // listing's current link, with the page's editions
                  // list as the fallback rendering source.
                  const edition = work.editions.find((e) => e.editionId === entry.editionId);
                  const receipt = entry.editionTitle || edition?.title;
                  const imprint = [
                    entry.editionPublisher || edition?.publisher,
                    entry.editionYear || edition?.publishYear,
                  ]
                    .filter(Boolean)
                    .join(', ');
                  const isbn = entry.editionIsbn13 || edition?.isbn13;
                  const rating = entry.review?.rating ?? 0;
                  return (
                    <li key={entry.review?.id.toString()} className="review">
                      <p className="review-rating">
                        <Stars rating={rating} />
                        <span>{rating} of 5</span>
                      </p>
                      <div>
                        <blockquote>{entry.review?.reviewText}</blockquote>
                        <p>
                          {entry.review?.customerName}, about the {entry.storeName} listing{' '}
                          {entry.verifiedPurchase && <b className="is-ok">Verified purchase</b>}{' '}
                          {entry.isSynthetic && <span className="synthetic-badge">Demo data</span>}
                        </p>
                        {receipt && (
                          <p className="quiet">
                            Edition: {receipt}
                            {imprint && ` (${imprint})`}
                            {isbn && `, ISBN ${isbn}`}
                          </p>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {work.demoEnabled && isMerchant && (
            <ReversibilityDemo client={client} work={work} onChanged={reload} />
          )}
        </div>

        <aside>
          <section>
            <h2>Editions</h2>
            {work.editions.length === 0 ? (
              <p className="quiet">The catalogue has no editions of this book yet.</p>
            ) : (
              <ul>
                {work.editions.map((edition) => (
                  <li key={edition.editionId.toString()} className="edition">
                    <h3>{edition.title}</h3>
                    <p className="quiet">
                      {[
                        edition.publisher,
                        edition.publishYear > 0 && edition.publishYear,
                        edition.language && languageName(edition.language),
                        edition.pageCount > 0 && `${edition.pageCount} pages`,
                        edition.isbn13 && `ISBN ${edition.isbn13}`,
                      ]
                        .filter(Boolean)
                        .join(', ')}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {work.offers.length > 0 && (
            <section className="card">
              <h2>Save these offers</h2>
              <p>
                The new page records where it came from: {plural(work.offers.length, 'listing')}, your
                name and today’s date.
              </p>
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  void createShelf();
                }}
              >
                <label className="field">
                  Save as
                  <select value={shelfKind} onChange={(e) => setShelfKind(e.target.value)}>
                    {KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {capital(kindLabel(kind))}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  Title
                  <input
                    type="text"
                    placeholder="Three editions of Effective Java"
                    value={shelfTitle}
                    onChange={(e) => setShelfTitle(e.target.value)}
                  />
                </label>
                {shelfMessage && (
                  <p className="field-error" role="alert">
                    {shelfMessage}
                  </p>
                )}
                <button
                  type="submit"
                  className="btn btn-go"
                  disabled={shelfTitle.trim() === '' || creatingShelf}
                >
                  {creatingShelf ? 'Saving' : `Create ${kindLabel(shelfKind)}`}
                </button>
              </form>
            </section>
          )}
        </aside>
      </div>

      {buying && (
        <BuyDialog
          title={work.title}
          storeName={buying.storeName}
          price={buying.price}
          onBuy={() => buyOffer(buying)}
          onClose={() => setBuying(null)}
        />
      )}
    </article>
  );
}

export default WorkPage;
