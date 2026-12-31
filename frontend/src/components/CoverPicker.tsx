import { useState } from 'react';
import type { Genre } from '../gen/bookstore_pb';
import { coverForIsbn, coverUrl, findCovers } from '../lib/covers';
import type { CoverChoice } from '../lib/covers';
import { Cover, Jacket } from './Jacket';
import './CoverPicker.css';

interface CoverPickerProps {
  /** The chosen cover's address, or '' for the drawn jacket. */
  value: string;
  onChange: (url: string) => void;
  isbn: string;
  title: string;
  author: string;
  publisher: string;
  publicationYear: string;
  genre: Genre;
  disabled?: boolean;
}

/** Lets a merchant choose the real cover that matches the copy they have. */
function CoverPicker({ value, onChange, disabled = false, ...book }: CoverPickerProps) {
  const [current] = useState(value);
  const [result, setResult] = useState<{ asked: string; choices: CoverChoice[] | null; note: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const { isbn, title, author, genre } = book;
  // Covers found for one book are not offered once the form describes another.
  const asked = JSON.stringify([isbn, title, author]);
  const { choices, note } = result?.asked === asked ? result : { choices: null, note: '' };

  const look = async () => {
    setBusy(true);
    try {
      // Either lookup on its own is useful: an ISBN alone names its
      // edition, and a title search needs no ISBN. One failing, or
      // having nothing to ask, must not lose the other's covers.
      const [exactResult, othersResult] = await Promise.allSettled([
        coverForIsbn(isbn),
        title.trim() === '' ? Promise.resolve([]) : findCovers(book),
      ]);
      const exact = exactResult.status === 'fulfilled' ? exactResult.value : null;
      const others = othersResult.status === 'fulfilled' ? othersResult.value : [];
      const found = [
        ...(exact ? [{ id: exact, label: 'Matches this ISBN' }] : []),
        ...others.filter((c) => c.id !== exact),
      ];
      // "No cover" is only true when every lookup answered.
      const failed = [exactResult, othersResult].find((r) => r.status === 'rejected');
      if (found.length === 0 && failed) throw failed.reason;
      setResult({
        asked,
        choices: found,
        note:
          found.length > 0
            ? 'Pick the one that looks like your copy. The nearest editions come first.'
            : 'Open Library has no cover for this book, so buyers see the drawn jacket.',
      });
    } catch {
      setResult({ asked, choices, note: 'Open Library did not answer. Try again in a moment.' });
    } finally {
      setBusy(false);
    }
  };

  const options = [
    { url: '', label: 'Drawn jacket' },
    ...(current ? [{ url: current, label: 'Current cover' }] : []),
    ...(choices ?? []).map((c) => ({ url: coverUrl(c.id), label: c.label })),
  ].filter((o, i, all) => all.findIndex((other) => other.url === o.url) === i);
  // The chosen cover stays listed, whatever the form says now.
  if (value && !options.some((o) => o.url === value)) {
    options.splice(1, 0, { url: value, label: 'Chosen cover' });
  }

  return (
    <fieldset className="cover-picker span-all" disabled={disabled}>
      <legend>Cover</legend>
      {options.length > 1 && (
        <div className="cover-choices">
          {options.map((o) => (
            <label key={o.url} className="cover-choice">
              <input
                type="radio"
                name="cover"
                className="sr-only-live"
                checked={value === o.url}
                onChange={() => onChange(o.url)}
              />
              <span className="cover-choice-stand">
                {o.url ? (
                  <Cover src={o.url.replace(/(\/b\/id\/\d+)-L/, '$1-M')} title={title} author={author} genre={genre} />
                ) : (
                  <Jacket title={title} author={author} genre={genre} />
                )}
              </span>
              <span className="cover-choice-label">{o.label}</span>
            </label>
          ))}
        </div>
      )}
      <p className="quiet" role="status">
        {note || 'Covers come from Open Library.'}
      </p>
      <button
        type="button"
        className="btn btn-line"
        onClick={look}
        disabled={busy || (title.trim() === '' && isbn.trim() === '')}
      >
        {busy ? 'Looking' : choices ? 'Look again' : 'Find covers'}
      </button>
    </fieldset>
  );
}

export default CoverPicker;
