import { describe, expect, it } from 'vitest';
import { capital, kindLabel, languageName, plural } from './format';

describe('format', () => {
  it('pluralises with the count', () => {
    expect(plural(1, 'book')).toBe('1 book');
    expect(plural(0, 'book')).toBe('0 books');
    expect(plural(2, 'verified purchase')).toBe('2 verified purchases');
  });

  it('labels kinds and capitalises', () => {
    expect(kindLabel('reading_list')).toBe('reading list');
    expect(capital('shelf')).toBe('Shelf');
    expect(capital('')).toBe('');
  });

  it('names languages, including library codes, and keeps unknown codes', () => {
    expect(languageName('en')).toBe('English');
    expect(languageName('chi')).toBe('Chinese');
    expect(languageName('fre')).toBe('French');
    expect(languageName('not a code!')).toBe('not a code!');
  });
});
