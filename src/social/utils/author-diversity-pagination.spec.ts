import { paginateByAuthorDiversity } from './author-diversity-pagination';

interface Item {
  id: string;
  pos: number;
  sender_address?: string;
}

// Same fallback as PopularRankingService: an item without a sender is its own
// author.
const authorKey = (item: Item) => item.sender_address || `post:${item.id}`;

// The implementation this util replaced (popular-ranking.service.ts on develop
// 2bafac6e, diversity enabled), kept verbatim as the reference.
function diversifyReference(items: Item[], limit: number): Item[] {
  const selected: Item[] = [];
  const deferred: Item[] = [];
  const selectedAuthors = new Set<string>();

  for (const item of items) {
    const key = authorKey(item);
    if (!selectedAuthors.has(key)) {
      selected.push(item);
      selectedAuthors.add(key);

      if (selected.length === limit) {
        return selected;
      }
      continue;
    }

    deferred.push(item);
  }

  return selected.concat(deferred.slice(0, limit - selected.length));
}

function paginateReference(
  items: Item[],
  limit: number,
  offset: number,
): Item[] {
  const targetEnd = offset + limit;
  const selectedItems: Item[] = [];
  let remainingItems = items;

  while (selectedItems.length < targetEnd && remainingItems.length > 0) {
    const pageItems = diversifyReference(remainingItems, limit);
    if (pageItems.length === 0) {
      break;
    }

    selectedItems.push(...pageItems);

    const selectedIds = new Set(pageItems.map((item) => item.id));
    remainingItems = remainingItems.filter((item) => !selectedIds.has(item.id));
  }

  return selectedItems.slice(offset, targetEnd);
}

function xorshift(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

function randomCase(seed: number) {
  const random = xorshift(seed);
  const int = (max: number) => Math.floor(random() * max);

  const size = random() < 0.05 ? 100 + int(400) : int(60);
  const authors = 1 + int(Math.max(1, size));
  // Half the cases rank a few authors far ahead of the rest.
  const skewed = random() < 0.5;
  const missingSenderRate = random() < 0.3 ? 0.2 : 0;
  const duplicateIdRate = random() < 0.2 ? 0.1 : 0;

  const items: Item[] = [];
  for (let pos = 0; pos < size; pos++) {
    const author = skewed ? Math.floor(authors * random() ** 3) : int(authors);
    const id =
      pos > 0 && random() < duplicateIdRate ? items[int(pos)].id : `p${pos}`;
    items.push({
      id,
      pos,
      ...(random() < missingSenderRate
        ? {}
        : { sender_address: `ak_${author}` }),
    });
  }

  const limit = random() < 0.2 ? 1 + int(size + 3) : 1 + int(12);
  const offset =
    random() < 0.5
      ? limit * int(Math.ceil((size + 1) / limit) + 1)
      : int(size + 2 * limit);
  return { items, limit, offset };
}

const positions = (items: Item[]) => items.map((item) => item.pos);

describe('paginateByAuthorDiversity', () => {
  const item = (id: string, sender?: string, pos = 0): Item => ({
    id,
    pos,
    ...(sender ? { sender_address: sender } : {}),
  });

  it('serves one post per author per page while other authors remain', () => {
    const items = [
      item('a1', 'ak_a'),
      item('a2', 'ak_a'),
      item('b1', 'ak_b'),
      item('c1', 'ak_c'),
    ];

    const ids = (offset: number) =>
      paginateByAuthorDiversity(items, 2, offset, authorKey).map((i) => i.id);

    expect(ids(0)).toEqual(['a1', 'b1']);
    expect(ids(2)).toEqual(['a2', 'c1']);
    expect(ids(4)).toEqual([]);
    // `page=1e300` passes @IsInt; its offset must still read as past the end.
    expect(ids(1e300)).toEqual([]);
  });

  it('tops a page up with the earliest leftovers when too few authors remain', () => {
    const items = [
      item('a1', 'ak_a'),
      item('a2', 'ak_a'),
      item('a3', 'ak_a'),
      item('b1', 'ak_b'),
      item('b2', 'ak_b'),
    ];

    const ids = (offset: number) =>
      paginateByAuthorDiversity(items, 3, offset, authorKey).map((i) => i.id);

    expect(ids(0)).toEqual(['a1', 'b1', 'a2']);
    expect(ids(3)).toEqual(['a3', 'b2']);
  });

  it('rejects a fractional, negative or zero page size and offset', () => {
    const items = [item('a1', 'ak_a')];

    for (const [limit, offset] of [
      [1.5, 0],
      [0, 0],
      [-1, 0],
      [Number.NaN, 0],
      [2, 0.5],
      [2, -2],
      [2, Number.POSITIVE_INFINITY],
    ]) {
      expect(() =>
        paginateByAuthorDiversity(items, limit, offset, authorKey),
      ).toThrow(RangeError);
    }
  });

  it('matches the replaced implementation on seeded random rankings', () => {
    for (let seed = 1; seed <= 3_000; seed++) {
      const { items, limit, offset } = randomCase(seed);

      const actual = positions(
        paginateByAuthorDiversity(items, limit, offset, authorKey),
      );
      const expected = positions(paginateReference(items, limit, offset));

      if (actual.join() !== expected.join()) {
        // Name the seed so a failure can be replayed on its own.
        expect({ seed, limit, offset, actual }).toEqual({
          seed,
          limit,
          offset,
          actual: expected,
        });
      }
    }
  });

  // Each page is asked for alone and loads only the items it may need.
  it('puts every item on one page when each page looks at a limited pool', () => {
    for (let seed = 1; seed <= 1_000; seed++) {
      const { items, limit } = randomCase(seed);
      const unique = [
        ...new Map(items.map((item) => [item.id, item])).values(),
      ];
      const poolSize = limit + (seed % 20);

      const served: Item[] = [];
      for (let offset = 0; offset < unique.length; offset += limit) {
        const loaded = unique.slice(0, offset + poolSize);
        served.push(
          ...paginateByAuthorDiversity(
            loaded,
            limit,
            offset,
            authorKey,
            poolSize,
          ),
        );
      }

      expect({ seed, served: positions(served).sort((a, b) => a - b) }).toEqual(
        {
          seed,
          served: positions(unique).sort((a, b) => a - b),
        },
      );
    }
  });

  // Counts work instead of timing it: the replaced loop re-filtered the whole
  // remaining list per round, about N²/2 id reads at limit=1.
  it('reads each item a bounded number of times, however deep the page', () => {
    let idReads = 0;
    const items: Item[] = Array.from({ length: 10_000 }, (_, pos) => {
      const id = `p${pos}`;
      return {
        pos,
        sender_address: `ak_${pos % 1_500}`,
        get id() {
          idReads++;
          return id;
        },
      };
    });

    for (const [limit, offset] of [
      [1, 9_000],
      [2, 9_998],
      [10, 9_000],
    ]) {
      idReads = 0;

      const page = paginateByAuthorDiversity(items, limit, offset, authorKey);

      expect(page).toHaveLength(limit);
      expect(idReads).toBeLessThan(5 * items.length);
    }
  });
});
