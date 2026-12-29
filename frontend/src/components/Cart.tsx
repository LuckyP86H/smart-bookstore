import { useEffect, useRef, useState } from 'react';
import { CartItem } from '../types/book';
import { errorText } from '../lib/errors';
import Icon from './Icon';
import { Cover } from './Jacket';
import Modal from './Modal';
import './Cart.css';

interface CartProps {
  items: CartItem[];
  /** The last book taken out, while it can still be put back. */
  removed: CartItem | null;
  onUndo: () => void;
  onUpdateQuantity: (bookId: bigint, quantity: number) => void;
  onRemove: (bookId: bigint) => void;
  onCheckout: () => Promise<void>;
  onClose: () => void;
}

function Cart({ items, removed, onUndo, onUpdateQuantity, onRemove, onCheckout, onClose }: CartProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [bought, setBought] = useState<number | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const undoButton = useRef<HTMLButtonElement>(null);
  // The Remove button has just gone, so focus moves to its opposite.
  useEffect(() => {
    if (removed) undoButton.current?.focus();
  }, [removed]);

  const total = items.reduce((sum, item) => sum + item.book.price * item.quantity, 0);
  const count = items.reduce((sum, item) => sum + item.quantity, 0);

  const checkOut = async () => {
    setBusy(true);
    setError(null);
    try {
      await onCheckout();
      setBought(count);
    } catch (err) {
      setError(errorText(err, 'The checkout failed.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal className="cart" label="Cart" onClose={onClose} locked={busy}>
      <div className="cart-panel" ref={panel} tabIndex={-1}>
        <div className="cart-head">
          <h2>Your cart</h2>
          <form method="dialog">
            <button className="btn btn-icon" aria-label="Close cart" disabled={busy}>
              <Icon name="close" />
            </button>
          </form>
        </div>

        {items.length === 0 ? (
          <div className="cart-empty">
            {bought !== null ? (
              <p role="status">
                <b>Thank you.</b> You bought {bought} {bought === 1 ? 'book' : 'books'}.
              </p>
            ) : (
              <p>Your cart is empty. Choose Add to cart on any book to start.</p>
            )}
            <form method="dialog">
              <button className="btn btn-go">Back to the shelves</button>
            </form>
          </div>
        ) : (
          <ul className="cart-items">
            {items.map(({ book, quantity }) => (
              <li key={book.id.toString()} className="cart-item">
                <div className="cart-cover">
                  <Cover src={book.coverImageUrl} title={book.title} author={book.author} genre={book.genre} />
                </div>
                <div>
                  <h3>{book.title}</h3>
                  <p className="quiet">
                    {book.author}. ${book.price.toFixed(2)} each
                  </p>
                  <div className="cart-row">
                    <div className="stepper" role="group" aria-label={`Copies of ${book.title}`}>
                      <button
                        type="button"
                        className="btn btn-icon"
                        aria-label="One fewer"
                        disabled={busy}
                        onClick={() => onUpdateQuantity(book.id, quantity - 1)}
                      >
                        <Icon name="minus" size={18} />
                      </button>
                      <span>{quantity}</span>
                      <button
                        type="button"
                        className="btn btn-icon"
                        aria-label="One more"
                        disabled={busy || quantity >= book.stockQuantity}
                        onClick={() => onUpdateQuantity(book.id, quantity + 1)}
                      >
                        <Icon name="plus" size={18} />
                      </button>
                    </div>
                    <span className="cart-price">${(book.price * quantity).toFixed(2)}</span>
                  </div>
                  {quantity >= book.stockQuantity && (
                    <p className="quiet">That is every copy in stock.</p>
                  )}
                  <button
                    type="button"
                    className="btn btn-text cart-remove"
                    aria-label={`Remove ${book.title}`}
                    disabled={busy}
                    onClick={() => onRemove(book.id)}
                  >
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        <div className="cart-undo" role="status">
          {removed && (
            <>
              <span>Removed {removed.book.title}</span>
              <button
                type="button"
                className="btn"
                disabled={busy}
                ref={undoButton}
                onClick={() => {
                  onUndo();
                  panel.current?.focus();
                }}
              >
                Undo
              </button>
            </>
          )}
        </div>

        {items.length > 0 && (
          <div className="cart-foot">
            {error && (
              <p className="field-error" role="alert">
                {error} Nothing was bought.
              </p>
            )}
            <p className="cart-total">
              <span>
                Total for {count} {count === 1 ? 'book' : 'books'}
              </span>
              ${total.toFixed(2)}
            </p>
            <button type="button" className="btn btn-buy btn-wide" disabled={busy} onClick={checkOut}>
              {busy ? 'Checking out' : 'Check out'}
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}

export default Cart;
