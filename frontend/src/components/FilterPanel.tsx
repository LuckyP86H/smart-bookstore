import { useEffect, useId, useRef, useState } from 'react';
import { Genre } from '../gen/bookstore_pb';
import type { Filters } from '../lib/route';
import Icon from './Icon';
import './FilterPanel.css';

type TextFilters = Omit<Filters, 'genre'>;

/** What is in the boxes. Prices stay text, so "0.5" can be typed. */
interface Draft {
  search: string;
  author: string;
  from: string;
  to: string;
}

const asPrice = (text: string) => Math.max(0, parseFloat(text) || 0);

const toDraft = (f: Filters): Draft => ({
  search: f.search,
  author: f.author,
  from: f.minPrice ? String(f.minPrice) : '',
  to: f.maxPrice ? String(f.maxPrice) : '',
});

const toFilters = (d: Draft): TextFilters => ({
  search: d.search,
  author: d.author,
  minPrice: asPrice(d.from),
  maxPrice: asPrice(d.to),
});

const matches = (a: TextFilters, b: TextFilters) =>
  a.search === b.search && a.author === b.author && a.minPrice === b.minPrice && a.maxPrice === b.maxPrice;

const TYPING_PAUSE_MS = 300;

interface FilterPanelProps {
  value: Filters;
  /** Called once typing pauses, not on every key. */
  onText: (text: TextFilters) => void;
  onClear: () => void;
}

/** Search, author and price. The genre filter is the shelf of spines above it. */
function FilterPanel({ value, onText, onClear }: FilterPanelProps) {
  const [showMore, setShowMore] = useState(false);
  const more = useId();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // The draft holds until the filters change to something else (Back, Clear).
  const [draft, setDraft] = useState<{ text: Draft; from: Filters } | null>(null);
  const text =
    draft && (draft.from === value || matches(toFilters(draft.text), value)) ? draft.text : toDraft(value);

  useEffect(() => () => clearTimeout(timer.current), []);

  const edit = (change: Partial<Draft>) => {
    const next = { ...text, ...change };
    setDraft({ text: next, from: value });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => onText(toFilters(next)), TYPING_PAUSE_MS);
  };
  const searchNow = () => {
    clearTimeout(timer.current);
    onText(toFilters(text));
  };
  const clear = () => {
    clearTimeout(timer.current);
    setDraft(null);
    onClear();
  };

  const extra = [value.author, value.minPrice, value.maxPrice].filter(Boolean).length;
  const any = extra > 0 || value.search !== '' || value.genre !== Genre.GENRE_UNSPECIFIED;

  return (
    <form
      className={`filters${showMore ? ' filters-open' : ''}`}
      role="search"
      aria-label="Books"
      onSubmit={(e) => {
        e.preventDefault();
        searchNow();
      }}
    >
      <div className="filter-bar">
        <label className="filter-search">
          <Icon name="search" />
          <span>Search</span>
          <input
            type="search"
            placeholder="Title or author"
            value={text.search}
            onChange={(e) => edit({ search: e.target.value })}
          />
        </label>
        <div className="filter-more" id={more}>
          <label className="filter-author">
            <span>Author</span>
            <input
              type="text"
              placeholder="Any author"
              value={text.author}
              onChange={(e) => edit({ author: e.target.value })}
            />
          </label>
          <label className="filter-price">
            <span>Lowest price</span>
            <input
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              placeholder="$0"
              value={text.from}
              onChange={(e) => edit({ from: e.target.value })}
            />
          </label>
          <label className="filter-price">
            <span>Highest price</span>
            <input
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              placeholder="No limit"
              value={text.to}
              onChange={(e) => edit({ to: e.target.value })}
            />
          </label>
        </div>
        {/* Lets Enter search at once; a form with several fields needs a submit button. */}
        <button type="submit" className="sr-only" tabIndex={-1}>
          Search
        </button>
      </div>
      <button
        type="button"
        className="btn btn-line filter-toggle"
        aria-expanded={showMore}
        aria-controls={more}
        onClick={() => setShowMore(!showMore)}
      >
        Filters{extra > 0 && ` (${extra})`}
      </button>
      {any && (
        <button type="button" className="btn btn-text" onClick={clear}>
          Clear filters
        </button>
      )}
    </form>
  );
}

export default FilterPanel;
