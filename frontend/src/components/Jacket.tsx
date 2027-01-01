import { useState } from 'react';
import type { Genre } from '../gen/bookstore_pb';
import { genreSlug } from '../lib/genres';
import './bookcase.css';

const DESIGNS = ['sun', 'label', 'arches', 'stripes', 'initial', 'peak', 'frame', 'waves'];
// Cloths whose lettering colour also works as a background.
const TURNS = new Set(['technology', 'biography', 'non-fiction', 'self-help', 'business', 'children']);

const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + (c.codePointAt(0) ?? 0)) >>> 0, 7);

interface JacketProps {
  title: string;
  author: string;
  genre: Genre;
}

/** A drawn jacket in the genre's cloth. The same title always gets the same one. */
export function Jacket({ title, author, genre }: JacketProps) {
  const slug = genreSlug(genre);
  const short = title.split(':')[0].trim() || 'Untitled';
  const h = hash(short);
  const design = DESIGNS[h % DESIGNS.length];
  const turned = (h >> 5) % 3 === 1 && TURNS.has(slug);
  const wide = /[^\p{Script=Latin}\p{P}\p{N}\p{Zs}]/u.test(short);
  const size =
    short.length > (wide ? 12 : 34)
      ? ' jacket-title-longest'
      : short.length > 17 || (!wide && short.split(' ').some((w) => w.length > 9))
        ? ' jacket-title-long'
        : '';
  return (
    <div className={`jacket design-${design} cloth-${slug}${turned ? ' jacket-turned' : ''}`} aria-hidden="true">
      <span className="jacket-art">
        {design === 'initial' && [...short.replace(/^(The|An?) /, '')][0]}
      </span>
      <span className={`jacket-title${size}`}>{short}</span>
      <span className="jacket-author">{author.split(',')[0]}</span>
    </div>
  );
}

// Covers shown once are in the browser's cache, so another page that shows the
// same one starts with it instead of flashing the drawn jacket.
const shown = new Set<string>();

/** The cover image. A drawn jacket stands in while it loads, and stays if there is no cover. */
export function Cover({
  src,
  eager = false,
  ...book
}: JacketProps & {
  src: string;
  /** For covers in view when the page opens. */
  eager?: boolean;
}) {
  const [failed, setFailed] = useState('');
  const [loaded, setLoaded] = useState(() => (shown.has(src) ? src : ''));
  if (!src || failed === src) return <Jacket {...book} />;
  return (
    <>
      {loaded !== src && <Jacket {...book} />}
      <img
        className={loaded === src ? 'cover-image' : 'cover-waiting'}
        src={src}
        alt=""
        loading={eager ? 'eager' : 'lazy'}
        decoding="async"
        fetchPriority={eager ? 'high' : 'auto'}
        onError={() => setFailed(src)}
        onLoad={(e) => {
          // Open Library answers "no cover" with a 1x1 image.
          if (e.currentTarget.naturalWidth < 10) setFailed(src);
          else {
            shown.add(src);
            setLoaded(src);
          }
        }}
      />
    </>
  );
}
