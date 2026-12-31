import { useEffect, useRef } from 'react';
import { Book, Genre } from '../gen/bookstore_pb';
import { genreLabel } from '../lib/genres';
import type { Filters } from '../lib/route';
import { usePageTitle } from '../lib/usePageTitle';
import type { CartItem } from '../types/book';
import BookCard, { BookGhost } from './BookCard';
import EmptyShelf from './EmptyShelf';
import FeaturedShelf from './FeaturedShelf';
import FilterPanel from './FilterPanel';
import { GenreShelf } from './Spines';
import Icon from './Icon';
import './Catalogue.css';

interface CatalogueProps {
  books: Book[];
  totalCount: number;
  loading: boolean;
  error: string | null;
  filters: Filters;
  onGenre: (genre: Genre) => void;
  onText: (text: Omit<Filters, 'genre'>) => void;
  onClear: () => void;
  onRetry: () => void;
  onAsk: () => void;
  cart: CartItem[];
  onBuyNow: (book: Book) => void;
  onAddToCart: (book: Book) => void;
  /** The signed-in merchant's store, whose listings can be edited. */
  ownStore: string | null;
  /** A book the assistant pointed to: scrolled to, then marked for a moment. */
  foundId: string | null;
  onFoundDone: () => void;
}

function Catalogue({
  books,
  totalCount,
  loading,
  error,
  filters,
  onGenre,
  onText,
  onClear,
  onRetry,
  onAsk,
  cart,
  onBuyNow,
  onAddToCart,
  ownStore,
  foundId,
  onFoundDone,
}: CatalogueProps) {
  const list = useRef<HTMLUListElement>(null);
  const genre = filters.genre === Genre.GENRE_UNSPECIFIED ? null : genreLabel(filters.genre);
  const title = genre ?? 'Available books';
  usePageTitle(genre ? `${genre} books` : 'Books');

  useEffect(() => {
    if (foundId === null || loading) return;
    const card = list.current?.querySelector(`[data-book-id="${foundId}"]`);
    if (card) {
      const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      card.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'center' });
      card.classList.add('book-found');
    }
    const timer = setTimeout(onFoundDone, 2400);
    return () => {
      clearTimeout(timer);
      card?.classList.remove('book-found');
    };
  }, [foundId, loading, onFoundDone]);

  const count = error
    ? 'Not loaded'
    : loading
      ? 'Loading books'
      : totalCount > books.length
        ? `First ${books.length} of ${totalCount} listings. Search to narrow them.`
        : `${books.length} ${books.length === 1 ? 'listing' : 'listings'}`;
  const priceClash = filters.maxPrice > 0 && filters.minPrice > filters.maxPrice;
  const typed = filters.search || filters.author || filters.minPrice || filters.maxPrice;

  return (
    <>
      <GenreShelf value={filters.genre} onChange={onGenre} />
      <div className="wrap catalogue" aria-busy={loading}>
        <div className="catalogue-head">
          <div className="catalogue-title">
            <h1>{title}</h1>
            <p className="quiet" role="status">
              {count}
            </p>
          </div>
          <button type="button" className="btn btn-line catalogue-ask" onClick={onAsk}>
            <Icon name="chat" size={20} />
            Ask
          </button>
          <FilterPanel value={filters} onText={onText} onClear={onClear} />
        </div>

        {!error && !genre && !typed && (
          <FeaturedShelf books={books} loading={loading} cart={cart} onAddToCart={onAddToCart} />
        )}

        {error ? (
          <EmptyShelf
            title="The books didn’t load"
            action={
              <button type="button" className="btn btn-go" onClick={onRetry}>
                Try again
              </button>
            }
          >
            <span role="alert">{error}</span>
            {cart.length > 0 && ' Your cart is still here.'}
          </EmptyShelf>
        ) : !loading && books.length === 0 ? (
          <EmptyShelf
            title={genre && !typed ? `No ${genre.toLowerCase()} books on the shelf` : 'No books match'}
            action={
              <button type="button" className="btn btn-go" onClick={onClear}>
                Show all books
              </button>
            }
          >
            {priceClash
              ? 'The lowest price is above the highest price. Change one of them.'
              : typed
                ? 'Try fewer words, another genre or a wider price range.'
                : genre
                  ? 'Choose another spine, or show everything.'
                  : 'No store has listed a book yet.'}
          </EmptyShelf>
        ) : (
          <ul className="book-grid" ref={list}>
            {loading && books.length === 0
              ? Array.from({ length: 12 }, (_, i) => <BookGhost key={i} />)
              : books.map((book, i) => (
                  <BookCard
                    key={book.id.toString()}
                    book={book}
                    eagerCover={i < 6}
                    canEdit={ownStore !== null && book.storeName === ownStore}
                    onBuyNow={onBuyNow}
                    onAddToCart={onAddToCart}
                    cartQuantity={cart.find((item) => item.book.id === book.id)?.quantity ?? 0}
                  />
                ))}
          </ul>
        )}
      </div>
    </>
  );
}

export default Catalogue;
