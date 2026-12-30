import { useEffect, useRef } from 'react';
import type { CSSProperties } from 'react';
import { Genre } from '../gen/bookstore_pb';
import { GENRES } from '../lib/genres';
import './bookcase.css';

const vars = (v: Record<string, string | number>) => v as CSSProperties;

// Width share, height in percent and binding for each spine on the genre shelf.
const SHAPES: [number, number, string][] = [
  [1.12, 96, 'label'],
  [0.92, 88, 'line'],
  [1.22, 97, 'plain'],
  [0.86, 84, 'cord'],
  [1.02, 92, 'double'],
  [1.12, 98, 'label'],
  [0.84, 86, 'line'],
  [1.06, 94, 'double'],
  [0.94, 90, 'foot'],
  [1.24, 100, 'plain'],
  [0.82, 87, 'double'],
  [0.9, 97, 'cord'],
  [1.04, 87, 'line'],
  [0.96, 95, 'label'],
  [1.18, 90, 'plain'],
  [1, 99, 'double'],
];

/** The genre filter: one cloth-bound spine per genre. */
export function GenreShelf({ value, onChange }: { value: Genre; onChange: (genre: Genre) => void }) {
  const row = useRef<HTMLDivElement>(null);

  // On narrow screens the row scrolls; keep the chosen spine in sight.
  useEffect(() => {
    const box = row.current;
    const chosen = box?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (box && chosen) {
      box.scrollLeft = chosen.offsetLeft - box.clientWidth / 2 + chosen.offsetWidth / 2;
    }
  }, [value]);

  const all = { value: Genre.GENRE_UNSPECIFIED, label: 'All genres', slug: 'all' };
  return (
    <div className="shelf">
      <div className="niche">
        <div className="wrap">
          <div className="genre-shelf" role="group" aria-label="Filter by genre" ref={row}>
            {[all, ...GENRES].map((g, i) => (
              <button
                key={g.value}
                type="button"
                className={`spine cloth-${g.slug} bind-${SHAPES[i][2]}`}
                style={vars({ '--w': SHAPES[i][0], '--h': SHAPES[i][1] })}
                aria-pressed={value === g.value}
                onClick={() => onChange(g.value)}
              >
                <span>{g.label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="board" />
    </div>
  );
}

// A fixed pseudo-random run, so decoration never changes between renders.
const BINDINGS = ['line', 'double', 'foot', 'cord', 'plain'];
const run = (seed: number) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;

interface RowProps {
  count: number;
  seed?: number;
  /** Percent height: lowest and range. */
  height?: [number, number];
  /** Pixel width: lowest and range. */
  width?: [number, number];
  className?: string;
  pile?: boolean;
}

/** Blank spines, for decoration only. */
export function RowOfBooks({
  count,
  seed = 23,
  height = [52, 44],
  width = [18, 26],
  className = '',
  pile = false,
}: RowProps) {
  const next = run(seed);
  const slug = () => GENRES[Math.floor(next() * GENRES.length)].slug;
  return (
    <div className={`row-of-books ${className}`} aria-hidden="true">
      {Array.from({ length: count }, (_, i) =>
        pile && i === Math.floor(count * 0.62) ? (
          <span className="pile" key={i}>
            {[0, 1, 2, 3].map((n) => (
              <span key={n} className={`cloth-${slug()}`} style={{ width: `${82 + next() * 18}%` }} />
            ))}
          </span>
        ) : (
          <span
            key={i}
            className={`spine cloth-${slug()} bind-${BINDINGS[Math.floor(next() * BINDINGS.length)]}`}
            style={vars({
              '--h': height[0] + next() * height[1],
              '--wd': `${width[0] + next() * width[1]}px`,
            })}
          />
        ),
      )}
    </div>
  );
}
