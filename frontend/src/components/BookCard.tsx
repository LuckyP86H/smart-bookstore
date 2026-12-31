import { Book } from '../gen/bookstore_pb';
import Link from './Link';
import { Cover } from './Jacket';
import Stars from './Stars';
import './BookCard.css';
import './synthetic-badge.css';

interface BookCardProps {
  book: Book;
  onBuyNow: (book: Book) => void;
  onAddToCart: (book: Book) => void;
  cartQuantity?: number; // Current quantity in cart for this book
  eagerCover?: boolean; // In the first row, so in view at once
  canEdit?: boolean; // Set only on the signed-in merchant's own listings
}

function Stock({ quantity }: { quantity: number }) {
  if (quantity <= 0) return <span className="book-stock is-bad">Out of stock</span>;
  if (quantity <= 3) return <span className="book-stock is-warn">Only {quantity} left</span>;
  return <span className="book-stock is-ok">{quantity} in stock</span>;
}

function BookCard({ book, onBuyNow, onAddToCart, cartQuantity = 0, eagerCover, canEdit }: BookCardProps) {
  const isOutOfStock = book.stockQuantity <= 0;
  const canAddToCart = book.stockQuantity > cartQuantity;

  return (
    <li className="book" data-book-id={book.id.toString()}>
      <div className="book-stand">
        <Cover src={book.coverImageUrl} title={book.title} author={book.author} genre={book.genre} eager={eagerCover} />
        {/* The title is the link that is announced; this one is for the pointer. */}
        {book.hasWork && (
          <Link className="cover-open" to={{ view: 'work', id: book.id }} aria-hidden="true" tabIndex={-1} />
        )}
        <span className="book-price">${book.price.toFixed(2)}</span>
        <Stock quantity={book.stockQuantity} />
      </div>
      <div className="book-text">
        <h2 className="book-title" title={book.title}>
          {/* Only linked listings have a work page (Book.has_work, fix
              round item 16): unlinked titles render as plain text, not
              as a link to GetWork's friendly 404. */}
          {book.hasWork ? (
            <Link to={{ view: 'work', id: book.id }}>{book.title}</Link>
          ) : (
            <span>{book.title}</span>
          )}
        </h2>
        <p className="book-author" title={book.author}>
          {book.author}
        </p>
        {(book.averageRating > 0 || book.totalSold > 0) && (
          <p className="book-record">
            {book.averageRating > 0 && (
              <>
                <Stars rating={book.averageRating} size={14} />
                <b>
                  <span className="sr-only">Rated </span>
                  {book.averageRating.toFixed(1)}
                  <span className="sr-only"> of 5</span>
                </b>
              </>
            )}
            {book.totalSold > 0 && <span className="book-sold">{book.totalSold} sold</span>}
          </p>
        )}
        {book.description && <p className="book-description">{book.description}</p>}
        <p className="book-store">
          {book.storeName} {book.isSynthetic && <span className="synthetic-badge">Demo data</span>}
        </p>
        {canEdit && (
          <Link
            className="btn btn-text book-edit"
            to={{ view: 'edit', id: book.id }}
            aria-label={`Edit listing: ${book.title}`}
          >
            Edit listing
          </Link>
        )}
      </div>
      {cartQuantity > 0 && <p className="book-in-cart">{cartQuantity} in cart</p>}
      <div className="book-actions">
        <button
          type="button"
          className="btn btn-line"
          onClick={() => onAddToCart(book)}
          disabled={!canAddToCart}
          aria-label={
            isOutOfStock
              ? `Add to cart: ${book.title} is out of stock`
              : canAddToCart
                ? `Add to cart: ${book.title}`
                : `All in cart: every copy of ${book.title}`
          }
        >
          {canAddToCart || isOutOfStock ? 'Add to cart' : 'All in cart'}
        </button>
        {!isOutOfStock && (
          <button
            type="button"
            className="btn btn-text"
            onClick={() => onBuyNow(book)}
            aria-label={`Buy now: ${book.title}`}
          >
            Buy now
          </button>
        )}
      </div>
    </li>
  );
}

/** Holds the place of a book while the list loads. */
export function BookGhost() {
  return (
    <li className="book book-ghost" aria-hidden="true">
      <div className="book-stand">
        <div className="jacket" />
      </div>
      <div className="book-text">
        <span />
        <span />
      </div>
    </li>
  );
}

export default BookCard;
