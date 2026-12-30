export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** "shelf", "reading list" and so on, from the stored kind. */
export const kindLabel = (kind: string): string => kind.replace(/_/g, ' ');

export const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

// Library catalogues use a few codes that Intl does not know.
const LIBRARY_CODES: Record<string, string> = { chi: 'zh', fre: 'fr', ger: 'de', dut: 'nl' };

/** "eng" or "en" as "English"; anything unknown is shown as recorded. */
export const languageName = (code: string): string => {
  try {
    return new Intl.DisplayNames('en', { type: 'language' }).of(LIBRARY_CODES[code] ?? code) ?? code;
  } catch {
    return code;
  }
};
