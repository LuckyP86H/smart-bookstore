import type { Book } from '../gen/bookstore_pb';
import { pickFeatured } from '../lib/featured';
import type { Reason } from '../lib/featured';
import type { CartItem } from '../types/book';
import { Cover } from './Jacket';
import Link from './Link';
import './FeaturedShelf.css';
import './synthetic-badge.css';

/** What the card says: only what the listing itself records. */
const says = (book: Book, reason: Reason): string => {
  if (reason === 'rated') return `Rated ${book.averageRating.toFixed(1)} of 5`;
  if (reason === 'sold') return `${book.totalSold} sold so far`;
  return 'Newest arrival';
};

interface FeaturedShelfProps {
  books: Book[];
  loading: boolean;
  cart: CartItem[];
  onAddToCart: (book: Book) => void;
}

/** Books turned face out, each with a card saying why it is there. */
function FeaturedShelf({ books, loading, cart, onAddToCart }: FeaturedShelfProps) {
  const picks = pickFeatured(books);
  // Holds its place while the first list loads, so the grid does not jump.
  const waiting = loading && books.length === 0;
  if (picks.length === 0 && !waiting) return null;

  return (
    <section className="featured" aria-labelledby="featured-title" aria-hidden={waiting || undefined}>
      <h2 id="featured-title">On the front table</h2>
      <ul className="featured-row">
        {waiting && <li className="featured-book" />}
        {picks.map(({ book, reason }) => {
          const inCart = cart.find((item) => item.book.id === book.id)?.quantity ?? 0;
          const canAdd = book.stockQuantity > inCart;
          return (
            <li key={book.id.toString()} className="featured-book">
              <div className="featured-cover">
                <Cover src={book.coverImageUrl} title={book.title} author={book.author} genre={book.genre} eager />
                {book.hasWork && (
                  <Link className="cover-open" to={{ view: 'work', id: book.id }} aria-hidden="true" tabIndex={-1} />
                )}
              </div>
              <div className="talker">
                <p className="talker-reason">{says(book, reason)}</p>
                <h3 title={book.title}>
                  {book.hasWork ? <Link to={{ view: 'work', id: book.id }}>{book.title}</Link> : <span>{book.title}</span>}
                </h3>
                <p className="talker-author">{book.author}</p>
                <p className="talker-price">
                  <b>${book.price.toFixed(2)}</b>
                  {book.isSynthetic && <span className="synthetic-badge">Demo data</span>}
                </p>
                <button
                  type="button"
                  className="btn talker-add"
                  disabled={!canAdd}
                  onClick={() => onAddToCart(book)}
                  aria-label={canAdd ? `Add to cart: ${book.title}` : `All in cart: every copy of ${book.title}`}
                >
                  {canAdd ? 'Add to cart' : 'All in cart'}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      <div className="board" />
    </section>
  );
}

export default FeaturedShelf;
