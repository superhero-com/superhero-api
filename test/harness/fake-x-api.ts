export interface FakeXUser {
  id: string;
  username: string;
  followers?: number;
}

export interface FakeXPost {
  id: string;
  /** The id of its author. */
  by: string;
  /** Left out when X gives no date. */
  at?: Date;
  text?: string;
  url?: string;
  kind?: 'replies' | 'retweets';
}

const reply = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status });

/**
 * Answers like the parts of X's API v2 the reward program reads, filters and
 * paging included. Install `x.fetch` as the global `fetch`; anything that is
 * not a request to X goes to `elsewhere`.
 */
export function createFakeXApi(elsewhere: (url: URL) => Response) {
  const x = {
    users: [] as FakeXUser[],
    posts: [] as FakeXPost[],
    /** Status to fail these reads with. */
    usersFail: 0,
    postsFail: 0,
    /** The reads received, such as `by/username/ann`, `100` or `100/tweets`. */
    reads: [] as string[],

    fetch: async (input: string | URL | Request): Promise<Response> => {
      const url = new URL(String(input));
      if (url.host !== 'api.x.com') return elsewhere(url);
      if (url.pathname === '/oauth2/token') {
        return reply(200, { access_token: 'token', expires_in: 7200 });
      }

      const path = url.pathname.replace('/2/users/', '');
      x.reads.push(path);
      if (path.endsWith('/tweets')) {
        return x.postsFail
          ? reply(x.postsFail)
          : reply(200, timeline(path.split('/')[0], url.searchParams));
      }
      if (x.usersFail) return reply(x.usersFail);
      const user = x.users.find(
        ({ id, username }) => path === id || path === `by/username/${username}`,
      );
      return user
        ? reply(200, {
            data: {
              id: user.id,
              username: user.username,
              ...(user.followers === undefined
                ? {}
                : { public_metrics: { followers_count: user.followers } }),
            },
          })
        : reply(200, { errors: [{ title: 'Not Found Error' }] });
    },
  };

  const timeline = (author: string, params: URLSearchParams) => {
    const since = params.get('since_id');
    const start = params.get('start_time');
    const excluded = params.get('exclude')?.split(',') ?? [];
    const size = Number(params.get('max_results'));
    const from = Number(params.get('pagination_token') ?? 0);
    const posts = x.posts
      .filter(
        ({ id, by, at, kind }) =>
          by === author &&
          !(kind && excluded.includes(kind)) &&
          (!since || BigInt(id) > BigInt(since)) &&
          (!start || !at || at >= new Date(start)),
      )
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1));
    return {
      data: posts.slice(from, from + size).map(({ id, at, text, url }) => ({
        id,
        text: text ?? '',
        created_at: at?.toISOString(),
        entities: { urls: url ? [{ expanded_url: url }] : [] },
      })),
      meta: {
        newest_id: posts[0]?.id,
        ...(posts.length > from + size
          ? { next_token: String(from + size) }
          : {}),
      },
    };
  };

  return x;
}
