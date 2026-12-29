import { useMemo, useSyncExternalStore } from 'react';
import { Genre } from '../gen/bookstore_pb';
import { GENRES } from './genres';

// The open view and the catalogue filters live in the query string, so
// Back, Forward, reload and shared links all work. A query string (not a
// path) means the server needs no extra routes.

export type View = 'books' | 'work' | 'shelves' | 'shelf' | 'add' | 'edit' | 'review';

export interface Filters {
  search: string;
  genre: Genre;
  author: string;
  minPrice: number;
  maxPrice: number;
}

export interface Route {
  view: View;
  /** The listing (work, edit) or creation (shelf) that is open. */
  id: bigint | null;
  filters: Filters;
}

export const NO_FILTERS: Filters = {
  search: '',
  genre: Genre.GENRE_UNSPECIFIED,
  author: '',
  minPrice: 0,
  maxPrice: 0,
};

const VIEWS: View[] = ['books', 'work', 'shelves', 'shelf', 'add', 'edit', 'review'];
const NAVIGATE = 'bookstore:navigate';

const price = (value: string | null): number => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

export function parseRoute(search: string): Route {
  const q = new URLSearchParams(search);
  const rawId = q.get('id') ?? '';
  // Ids start at 1; 0 is the proto default, never a real listing or shelf.
  const parsed = /^\d{1,18}$/.test(rawId) ? BigInt(rawId) : null;
  const id = parsed !== null && parsed > 0n ? parsed : null;
  let view = VIEWS.find((v) => v === q.get('view')) ?? 'books';
  if ((view === 'work' || view === 'edit' || view === 'shelf') && id === null) view = 'books';
  return {
    view,
    id,
    filters: {
      search: q.get('q') ?? '',
      genre: GENRES.find((g) => g.slug === q.get('genre'))?.value ?? Genre.GENRE_UNSPECIFIED,
      author: q.get('author') ?? '',
      minPrice: price(q.get('from')),
      maxPrice: price(q.get('to')),
    },
  };
}

export type Target = { view: View; id?: bigint; filters?: Filters };

export function routeUrl({ view, id, filters }: Target): string {
  const q = new URLSearchParams();
  if (view !== 'books') q.set('view', view);
  if (id !== undefined) q.set('id', id.toString());
  if (view === 'books' && filters) {
    if (filters.search) q.set('q', filters.search);
    const genre = GENRES.find((g) => g.value === filters.genre);
    if (genre) q.set('genre', genre.slug);
    if (filters.author) q.set('author', filters.author);
    if (filters.minPrice > 0) q.set('from', String(filters.minPrice));
    if (filters.maxPrice > 0) q.set('to', String(filters.maxPrice));
  }
  const query = q.toString();
  return window.location.pathname + (query ? `?${query}` : '');
}

export function navigate(target: Target, { replace = false } = {}) {
  const url = routeUrl(target);
  if (url === window.location.pathname + window.location.search) return;
  if (replace) {
    window.history.replaceState(window.history.state, '', url);
  } else {
    // Remember where this page was scrolled to, for the way back.
    window.history.replaceState({ y: window.scrollY }, '');
    window.history.pushState({ y: 0 }, '', url);
  }
  window.dispatchEvent(new Event(NAVIGATE));
}

const subscribe = (onChange: () => void) => {
  window.addEventListener('popstate', onChange);
  window.addEventListener(NAVIGATE, onChange);
  return () => {
    window.removeEventListener('popstate', onChange);
    window.removeEventListener(NAVIGATE, onChange);
  };
};

export function useRoute(): Route {
  const search = useSyncExternalStore(subscribe, () => window.location.search);
  return useMemo(() => parseRoute(search), [search]);
}
