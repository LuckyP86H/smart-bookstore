// The fields Add a book and Edit listing share, checked the same way in
// both. One deliberate difference: adding needs a price above $0, while
// editing keeps $0 allowed, so a listing already priced $0 can still be
// corrected without inventing a price. The Worker allows $0 in both.

export interface ListingFields {
  title: string;
  author: string;
  publicationYear: string;
  pageCount: string;
  price: string;
  /** Add a book only; Edit listing leaves stock to its own control. */
  stockQuantity?: string;
}

export type ListingField = keyof ListingFields;

// publicationYear, pageCount and stockQuantity are int32 in the proto;
// a longer digit string would silently wrap on the wire.
const INT32_MAX = 2147483647;

const wholeNumber = (text: string): boolean => {
  const trimmed = text.trim();
  return /^\d*$/.test(trimmed) && Number(trimmed || 0) <= INT32_MAX;
};

export function validateListingFields(
  fields: ListingFields,
  { requirePositivePrice }: { requirePositivePrice: boolean },
): Partial<Record<ListingField, string>> {
  const problems: Partial<Record<ListingField, string>> = {};
  if (fields.title.trim() === '') problems.title = 'Enter the title.';
  if (fields.author.trim() === '') problems.author = 'Enter the author.';
  if (!wholeNumber(fields.publicationYear)) problems.publicationYear = 'Use digits only, like 2008.';
  if (!wholeNumber(fields.pageCount)) problems.pageCount = 'Use digits only, like 431.';
  const price = Number(fields.price);
  if (requirePositivePrice) {
    if (!Number.isFinite(price) || price <= 0) {
      problems.price = 'Enter a price above $0, like 12.50.';
    }
  } else if (fields.price.trim() === '' || !Number.isFinite(price) || price < 0) {
    problems.price = 'Enter a price, like 12.50.';
  }
  if (
    fields.stockQuantity !== undefined &&
    (fields.stockQuantity.trim() === '' || !wholeNumber(fields.stockQuantity))
  ) {
    problems.stockQuantity = 'Enter a whole number, 0 or more.';
  }
  return problems;
}
