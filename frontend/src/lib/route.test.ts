import { describe, expect, it } from 'vitest';
import { Genre } from '../gen/bookstore_pb';
import { NO_FILTERS, parseRoute } from './route';

describe('parseRoute', () => {
  it('defaults to the catalogue with no filters', () => {
    expect(parseRoute('')).toEqual({ view: 'books', id: null, filters: NO_FILTERS });
    expect(parseRoute('?view=nonsense')).toEqual({
      view: 'books',
      id: null,
      filters: NO_FILTERS,
    });
  });

  it('reads a work, edit and shelf id', () => {
    expect(parseRoute('?view=work&id=42')).toMatchObject({ view: 'work', id: 42n });
    expect(parseRoute('?view=edit&id=7')).toMatchObject({ view: 'edit', id: 7n });
    expect(parseRoute('?view=shelf&id=9007199254740993')).toMatchObject({
      view: 'shelf',
      id: 9007199254740993n,
    });
  });

  it('falls back to the catalogue when an id view has no usable id', () => {
    for (const search of [
      '?view=work',
      '?view=work&id=0',
      '?view=edit&id=-1',
      '?view=shelf&id=1.5',
      '?view=work&id=abc',
      '?view=work&id=1234567890123456789',
    ]) {
      expect(parseRoute(search)).toMatchObject({ view: 'books', id: null });
    }
  });

  it('reads filters, ignoring unusable prices and genres', () => {
    expect(
      parseRoute('?q=dune&genre=science-fiction&author=Herbert&from=5&to=20.5').filters,
    ).toEqual({
      search: 'dune',
      genre: Genre.SCIENCE_FICTION,
      author: 'Herbert',
      minPrice: 5,
      maxPrice: 20.5,
    });
    expect(parseRoute('?genre=nope&from=-3&to=Infinity').filters).toEqual(NO_FILTERS);
  });
});
