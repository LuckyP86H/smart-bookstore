export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** "shelf", "reading list" and so on, from the stored kind. */
export const kindLabel = (kind: string): string => kind.replace(/_/g, ' ');

export const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
