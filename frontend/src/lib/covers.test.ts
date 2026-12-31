import { describe, expect, it } from 'vitest';
import { coverForIsbn, coverUrl, findCovers } from './covers';

const query = { title: 'Dune', author: 'Frank Herbert', publisher: '', publicationYear: '' };

const library = (entries: unknown[]) => {
  const asked: string[] = [];
  const get = async (url: string) => {
    asked.push(url);
    return url.includes('/search.json') ? { docs: [{ key: '/works/OL1W' }] } : { entries };
  };
  return { asked, get };
};

describe('coverForIsbn', () => {
  it('takes the exact edition’s cover id', async () => {
    const get = async () => ({
      'ISBN:9780460018364': { cover: { large: 'https://covers.openlibrary.org/b/id/8758786-L.jpg' } },
    });
    expect(await coverForIsbn('978-0-460-01836-4', get)).toBe(8758786);
  });

  it('answers null when the edition is unknown or has no cover', async () => {
    expect(await coverForIsbn('9780118005487', async () => ({}))).toBeNull();
    expect(await coverForIsbn('9780118005487', async () => ({ 'ISBN:9780118005487': {} }))).toBeNull();
  });

  it('does not ask about text that is not an ISBN', async () => {
    const get = async () => {
      throw new Error('asked');
    };
    expect(await coverForIsbn('', get)).toBeNull();
    expect(await coverForIsbn('12345', get)).toBeNull();
  });
});

describe('findCovers', () => {
  it('skips editions without a cover and repeats of the same one', async () => {
    const { get } = library([
      { publishers: ['Ace'], publish_date: '1990' },
      { covers: [-1], publish_date: '1991' },
      { covers: [null, 7], publishers: ['Ace'], publish_date: 'June 1, 1990' },
      { covers: [7], publishers: ['Ace'], publish_date: '1992' },
      { covers: [8] },
    ]);
    expect(await findCovers(query, get)).toEqual([
      { id: 7, label: 'Ace, 1990' },
      { id: 8, label: 'Edition details not recorded' },
    ]);
  });

  it('puts the same publisher and the nearest year first', async () => {
    const { get } = library([
      { covers: [1], publishers: ['Other'], publish_date: '2020' },
      { covers: [2], publishers: ['Other'], publish_date: '1966' },
      { covers: [3], publishers: ['Chilton Books'], publish_date: '1970' },
    ]);
    const found = await findCovers({ ...query, publisher: 'Chilton', publicationYear: '1965' }, get);
    expect(found.map((c) => c.id)).toEqual([3, 2, 1]);
  });

  it('matches a publisher by whole words, not inside another name', async () => {
    const { get } = library([
      { covers: [1], publishers: ['Space Books'], publish_date: '1990' },
      { covers: [2], publishers: ['Ace'], publish_date: '1990' },
    ]);
    const found = await findCovers({ ...query, publisher: 'Ace Books', publicationYear: '1990' }, get);
    expect(found.map((c) => c.id)).toEqual([2, 1]);
  });

  it('keeps one work’s covers when the other work’s editions fail to load', async () => {
    const get = async (url: string) => {
      if (url.includes('/search.json')) return { docs: [{ key: '/works/OL1W' }, { key: '/works/OL2W' }] };
      if (url.includes('OL1W')) throw new Error('down');
      return { entries: [{ covers: [9], publishers: ['Ace'], publish_date: '1990' }] };
    };
    expect(await findCovers(query, get)).toEqual([{ id: 9, label: 'Ace, 1990' }]);
  });

  it('does not report "none" when a work failed to load', async () => {
    const get = async (url: string) => {
      if (url.includes('/search.json')) return { docs: [{ key: '/works/OL1W' }, { key: '/works/OL2W' }] };
      if (url.includes('OL1W')) throw new Error('down');
      return { entries: [] };
    };
    await expect(findCovers(query, get)).rejects.toThrow();
  });

  it('shows at most twelve, and escapes what was typed', async () => {
    const { asked, get } = library(Array.from({ length: 30 }, (_, i) => ({ covers: [i + 1] })));
    expect(await findCovers({ ...query, title: 'A & B?' }, get)).toHaveLength(12);
    expect(new URL(asked[0]).searchParams.get('title')).toBe('A & B?');
  });
});

it('links covers by id, and asks for a 404 rather than a blank image', () => {
  expect(coverUrl(7)).toBe('https://covers.openlibrary.org/b/id/7-L.jpg?default=false');
});
