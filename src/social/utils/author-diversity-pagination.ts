interface AuthorQueue {
  // Rank positions of one author's items, ascending.
  positions: number[];
  next: number;
}

const headOf = (queue: AuthorQueue) => queue.positions[queue.next];

/** Binary min-heap of author queues, ordered by the rank of their next item. */
class AuthorQueueHeap {
  private readonly nodes: AuthorQueue[] = [];

  push(queue: AuthorQueue): void {
    const nodes = this.nodes;
    let index = nodes.push(queue) - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (headOf(nodes[parent]) <= headOf(queue)) {
        break;
      }
      nodes[index] = nodes[parent];
      index = parent;
    }
    nodes[index] = queue;
  }

  pop(): AuthorQueue | undefined {
    const nodes = this.nodes;
    const top = nodes[0];
    const last = nodes.pop();
    if (nodes.length === 0 || last === undefined) {
      return top;
    }
    let index = 0;
    for (;;) {
      const left = 2 * index + 1;
      if (left >= nodes.length) {
        break;
      }
      const right = left + 1;
      const child =
        right < nodes.length && headOf(nodes[right]) < headOf(nodes[left])
          ? right
          : left;
      if (headOf(nodes[child]) >= headOf(last)) {
        break;
      }
      nodes[index] = nodes[child];
      index = child;
    }
    nodes[index] = last;
    return top;
  }
}

// A page replays every round before it: each takes the first item of the
// next `limit` authors in rank order, tops up with the earliest leftovers, and
// never reuses a served id. A per-author heap makes that O(N log authors).
// Round i only sees the first `i * limit + poolSize` items: that is all its own
// page loaded, and a later page must replay the round as it was served.
export function paginateByAuthorDiversity<T extends { id: string }>(
  items: readonly T[],
  limit: number,
  offset: number,
  authorKey: (item: T) => string,
  poolSize = Infinity,
): T[] {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !Number.isInteger(offset) ||
    offset < 0
  ) {
    throw new RangeError(
      `Expected a positive integer limit and a non-negative integer offset, got ${limit} and ${offset}`,
    );
  }
  // Every round serves distinct positions, so nothing lies past the end. This
  // also covers offsets too large to add `limit` to exactly.
  if (offset >= items.length) {
    return [];
  }

  const queuesByAuthor = new Map<string, AuthorQueue>();
  const heap = new AuthorQueueHeap();
  let admitted = 0;
  const admitUpTo = (end: number): void => {
    for (; admitted < end && admitted < items.length; admitted++) {
      const key = authorKey(items[admitted]);
      let queue = queuesByAuthor.get(key);
      if (!queue) {
        queue = { positions: [], next: 0 };
        queuesByAuthor.set(key, queue);
      }
      // A queue is in the heap while it has items left.
      const isQueued = queue.next < queue.positions.length;
      queue.positions.push(admitted);
      if (!isQueued) {
        heap.push(queue);
      }
    }
  };

  const servedIds = new Set<string>();
  // A queue may sit in the heap behind an item whose id an earlier round
  // served, so skip those lazily and re-queue at the true head.
  const popEarliest = (): AuthorQueue | undefined => {
    for (let queue = heap.pop(); queue; queue = heap.pop()) {
      const before = queue.next;
      while (
        queue.next < queue.positions.length &&
        servedIds.has(items[headOf(queue)].id)
      ) {
        queue.next++;
      }
      if (queue.next === before) {
        return queue;
      }
      if (queue.next < queue.positions.length) {
        heap.push(queue);
      }
    }
    return undefined;
  };
  const take = (queue: AuthorQueue): T => {
    const item = items[headOf(queue)];
    queue.next++;
    if (queue.next < queue.positions.length) {
      heap.push(queue);
    }
    return item;
  };

  const targetEnd = offset + limit;
  const served: T[] = [];
  while (served.length < targetEnd) {
    admitUpTo(served.length + poolSize);
    const heads: AuthorQueue[] = [];
    while (heads.length < limit) {
      const queue = popEarliest();
      if (!queue) {
        break;
      }
      heads.push(queue);
    }
    const round = heads.map(take);
    while (round.length < limit) {
      const queue = popEarliest();
      if (!queue) {
        break;
      }
      round.push(take(queue));
    }
    if (round.length === 0) {
      break;
    }
    served.push(...round);
    for (const item of round) {
      servedIds.add(item.id);
    }
  }

  return served.slice(offset, targetEnd);
}
