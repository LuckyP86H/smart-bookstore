import { describe, expect, it } from 'vitest';
import { validateListingFields } from './listing';
import type { ListingFields } from './listing';

const valid: ListingFields = {
  title: 'Dune',
  author: 'Frank Herbert',
  publicationYear: '1965',
  pageCount: '688',
  price: '12.50',
  stockQuantity: '3',
};

describe('validateListingFields', () => {
  it('accepts a complete listing in both forms', () => {
    expect(validateListingFields(valid, { requirePositivePrice: true })).toEqual({});
    expect(validateListingFields(valid, { requirePositivePrice: false })).toEqual({});
  });

  it('reports every problem at once', () => {
    const problems = validateListingFields(
      { title: ' ', author: '', publicationYear: '19a5', pageCount: '-1', price: '', stockQuantity: '' },
      { requirePositivePrice: true },
    );
    expect(Object.keys(problems).sort()).toEqual([
      'author',
      'pageCount',
      'price',
      'publicationYear',
      'stockQuantity',
      'title',
    ]);
  });

  it('adding needs a finite price above $0; editing keeps $0 but not Infinity', () => {
    for (const price of ['0', '-1', 'Infinity', '1e999', 'abc', '']) {
      expect(
        validateListingFields({ ...valid, price }, { requirePositivePrice: true }).price,
      ).toBeDefined();
    }
    expect(validateListingFields({ ...valid, price: '0' }, { requirePositivePrice: false })).toEqual({});
    for (const price of ['-1', 'Infinity', '1e999', 'abc', '']) {
      expect(
        validateListingFields({ ...valid, price }, { requirePositivePrice: false }).price,
      ).toBeDefined();
    }
  });

  it('whole numbers must fit the proto int32 fields', () => {
    expect(
      validateListingFields({ ...valid, publicationYear: '99999999999999999999' }, { requirePositivePrice: true })
        .publicationYear,
    ).toBeDefined();
    expect(
      validateListingFields({ ...valid, stockQuantity: '2147483648' }, { requirePositivePrice: true })
        .stockQuantity,
    ).toBeDefined();
    // Optional year/pages may stay blank.
    expect(
      validateListingFields({ ...valid, publicationYear: '', pageCount: '' }, { requirePositivePrice: true }),
    ).toEqual({});
  });
});
