// Finds real covers on Open Library. Covers are linked, never copied, and by
// cover id, which Open Library does not rate-limit (docs/P4-BOOKS-FINAL-PLAN.md,
// sections 1 and 4.5).

const SITE = 'https://openlibrary.org';
const MOST_SHOWN = 12;

export interface CoverChoice {
  id: number;
  /** The edition it belongs to, such as "John Day Company, 1947". */
  label: string;
}

export interface CoverQuery {
  title: string;
  author: string;
  publisher: string;
  publicationYear: string;
}

interface Edition {
  covers?: (number | null)[];
  publishers?: string[];
  publish_date?: string;
}

type Get = (url: string) => Promise<unknown>;

const getJson: Get = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Open Library answered ${response.status}`);
  return response.json();
};

export const coverUrl = (id: number, size: 'M' | 'L' = 'L'): string =>
  `https://covers.openlibrary.org/b/id/${id}-${size}.jpg?default=false`;

const yearOf = (date = ''): string => /\b\d{4}\b/.exec(date)?.[0] ?? '';

/** The cover of the exact edition with this ISBN, or null. */
export async function coverForIsbn(isbn: string, get: Get = getJson): Promise<number | null> {
  const digits = isbn.replace(/[\s-]/g, '').toUpperCase();
  if (!/^(\d{9}[\dX]|\d{13})$/.test(digits)) return null;
  const key = `ISBN:${digits}`;
  const found = (await get(`${SITE}/api/books?bibkeys=${key}&format=json&jscmd=data`)) as Record<
    string,
    { cover?: { large?: string } } | undefined
  >;
  const id = /\/b\/id\/(\d+)-/.exec(found[key]?.cover?.large ?? '')?.[1];
  return id ? Number(id) : null;
}

/** Covers of the editions of a book, the ones most like this copy first. */
export async function findCovers(query: CoverQuery, get: Get = getJson): Promise<CoverChoice[]> {
  const search = new URLSearchParams({ title: query.title.trim(), fields: 'key', limit: '2' });
  if (query.author.trim()) search.set('author', query.author.trim());
  const { docs = [] } = (await get(`${SITE}/search.json?${search}`)) as { docs?: { key: string }[] };
  // One work's editions failing to load must not lose the other's covers.
  const settled = await Promise.allSettled(
    docs.map((d) => get(`${SITE}${d.key}/editions.json?limit=200`) as Promise<{ entries?: Edition[] }>),
  );
  const lists = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []));

  const publisher = query.publisher.trim().toLowerCase();
  // Whole words only, either way round: "Ace" is not "Space Books", and
  // a typed "Ace Books" still matches an edition recorded as "Ace".
  const named = (whole: string, part: string) =>
    part !== '' &&
    new RegExp(`(^|[^a-z0-9])${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(whole);
  const year = Number(query.publicationYear) || 0;
  const distance = (e: Edition): number => {
    const own = Number(yearOf(e.publish_date));
    const years = year && own ? Math.min(Math.abs(own - year), 200) : 200;
    const same = e.publishers?.some((p) => named(p.toLowerCase(), publisher) || named(publisher, p.toLowerCase()));
    return years - (same ? 100 : 0);
  };

  const choices = new Map<number, string>();
  for (const e of lists.flatMap((l) => l.entries ?? []).sort((a, b) => distance(a) - distance(b))) {
    const id = e.covers?.find((c) => c !== null && c > 0);
    if (!id || choices.has(id)) continue;
    const label = [e.publishers?.[0], yearOf(e.publish_date)].filter(Boolean).join(', ');
    choices.set(id, label || 'Edition details not recorded');
    if (choices.size === MOST_SHOWN) break;
  }
  // "None" is only true when every work answered.
  if (choices.size === 0 && lists.length < docs.length) throw new Error('Open Library did not answer');
  return [...choices].map(([id, label]) => ({ id, label }));
}
