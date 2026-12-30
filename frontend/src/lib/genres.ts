import { Genre } from '../gen/bookstore_pb';

/** Shelf order, with the names shown to people. */
export const GENRES: { value: Genre; label: string; slug: string }[] = [
  { value: Genre.FICTION, label: 'Fiction', slug: 'fiction' },
  { value: Genre.NON_FICTION, label: 'Non-fiction', slug: 'non-fiction' },
  { value: Genre.SCIENCE, label: 'Science', slug: 'science' },
  { value: Genre.HISTORY, label: 'History', slug: 'history' },
  { value: Genre.BIOGRAPHY, label: 'Biography', slug: 'biography' },
  { value: Genre.MYSTERY, label: 'Mystery', slug: 'mystery' },
  { value: Genre.ROMANCE, label: 'Romance', slug: 'romance' },
  { value: Genre.FANTASY, label: 'Fantasy', slug: 'fantasy' },
  { value: Genre.SCIENCE_FICTION, label: 'Science fiction', slug: 'science-fiction' },
  { value: Genre.THRILLER, label: 'Thriller', slug: 'thriller' },
  { value: Genre.HORROR, label: 'Horror', slug: 'horror' },
  { value: Genre.SELF_HELP, label: 'Self-help', slug: 'self-help' },
  { value: Genre.BUSINESS, label: 'Business', slug: 'business' },
  { value: Genre.TECHNOLOGY, label: 'Technology', slug: 'technology' },
  { value: Genre.CHILDREN, label: 'Children', slug: 'children' },
];

export const genreLabel = (genre: Genre): string =>
  GENRES.find((g) => g.value === genre)?.label ?? 'No genre';

/** Names the cloth colour in bookcase.css. */
export const genreSlug = (genre: Genre): string =>
  GENRES.find((g) => g.value === genre)?.slug ?? 'none';
