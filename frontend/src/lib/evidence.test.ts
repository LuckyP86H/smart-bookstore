import { describe, expect, it } from 'vitest';
import { plainWords, toEvidence, vetoText } from './evidence';

// Every band public.pathb_bands / authorVerdict can return (supabase
// migration 20261111130600, worker/src/db/pathb.ts), and its grouping.
const REAL_BANDS: [string, string][] = [
  // identifier
  ['agree', 'agrees'],
  ['disjoint', 'differs'],
  // title: none is the lowest similarity, below low
  ['none', 'differs'],
  ['low', 'differs'],
  ['mid', 'close'],
  ['high', 'agrees'],
  // author
  ['alias', 'close'],
  ['partial', 'close'],
  ['conflict', 'differs'],
  // year / pages
  ['exact', 'agrees'],
  ['near', 'close'],
  ['far', 'differs'],
  ['distant', 'differs'],
  // publisher
  ['disagree', 'differs'],
  // language
  ['same', 'agrees'],
  ['overlap', 'close'],
];

describe('toEvidence', () => {
  it.each(REAL_BANDS)('groups band %s as %s and keeps the band name', (band, verdict) => {
    expect(toEvidence([['Title', band]])).toEqual([{ field: 'Title', band, verdict }]);
  });

  it('groups missing and absent bands as Not recorded', () => {
    expect(toEvidence([['Year', 'missing'], ['Pages', undefined]])).toEqual([
      { field: 'Year', band: 'missing', verdict: 'missing' },
      { field: 'Pages', band: 'missing', verdict: 'missing' },
    ]);
  });

  it('keeps an unknown band name visible instead of hiding it', () => {
    const [evidence] = toEvidence([['Title', 'some_future_band']]);
    expect(evidence.band).toBe('some_future_band');
    expect(evidence.verdict).toBe('missing');
  });
});

describe('plainWords / vetoText', () => {
  it('turns codes into words', () => {
    expect(plainWords('author_conflict')).toBe('author conflict');
    expect(vetoText(['companion_vs_parent', 'author_conflict'])).toBe(
      'companion vs parent, author conflict',
    );
    expect(vetoText(undefined)).toBe('');
  });
});
