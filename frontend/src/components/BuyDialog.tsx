import { useState } from 'react';
import { errorText } from '../lib/errors';
import Modal from './Modal';
import './BuyDialog.css';

interface BuyDialogProps {
  title: string;
  storeName: string;
  price: number;
  onBuy: () => Promise<unknown>;
  onClose: () => void;
}

/** A purchase cannot be undone, so it always asks once, with the price in view. */
function BuyDialog({ title, storeName, price, onBuy, onClose }: BuyDialogProps) {
  const [state, setState] = useState<'ask' | 'busy' | 'done'>('ask');
  const [error, setError] = useState<string | null>(null);
  const amount = `$${price.toFixed(2)}`;

  const buy = async () => {
    setState('busy');
    setError(null);
    try {
      await onBuy();
      setState('done');
    } catch (err) {
      setError(errorText(err, 'The purchase failed.'));
      setState('ask');
    }
  };

  return (
    <Modal className="buy-dialog" label={state === 'done' ? 'Purchase complete' : 'Confirm purchase'} onClose={onClose} locked={state === 'busy'}>
      <div className="buy-panel">
        {state === 'done' ? (
          <>
            <h2>It’s yours</h2>
            <p role="status">
              You bought {title} from {storeName} for {amount}.
            </p>
            <form method="dialog">
              <button className="btn btn-go" autoFocus>
                Done
              </button>
            </form>
          </>
        ) : (
          <>
            <h2>Buy this book for {amount}?</h2>
            <p>
              One copy of {title}, sold by {storeName}. This can’t be undone.
            </p>
            {error && (
              <p className="field-error" role="alert">
                {error} Nothing was bought.
              </p>
            )}
            <form method="dialog" className="btn-row">
              <button type="button" className="btn btn-buy" disabled={state === 'busy'} onClick={buy}>
                {state === 'busy' ? 'Buying' : `Buy for ${amount}`}
              </button>
              <button className="btn btn-line" disabled={state === 'busy'}>Keep browsing</button>
            </form>
          </>
        )}
      </div>
    </Modal>
  );
}

export default BuyDialog;
