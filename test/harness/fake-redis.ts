type Entry = { value: string | Map<string, number>; expiresAt: number };

/**
 * The state every {@link FakeRedis} client shares, like one Redis server.
 * Keys expire by `Date.now()`, so a faked clock expires them too.
 */
export const redisServer = {
  entries: new Map<string, Entry>(),
  /** Names of the commands received. */
  commands: [] as string[],
  /** Refuses every command, like a lost connection. */
  down: false,
  /** Commands wait for this before they answer. */
  hold: undefined as Promise<void> | undefined,

  reset() {
    this.entries.clear();
    this.commands = [];
    this.down = false;
    this.hold = undefined;
  },
};

const read = (key: string): Entry | undefined => {
  const entry = redisServer.entries.get(key);
  if (entry && entry.expiresAt <= Date.now()) {
    redisServer.entries.delete(key);
    return undefined;
  }
  return entry;
};
const sortedSet = (key: string) =>
  (read(key)?.value as Map<string, number>) ?? new Map<string, number>();

/**
 * The part of ioredis that specs need, in memory:
 * `jest.mock('ioredis', () => jest.requireActual('@/test/harness/fake-redis'))`.
 */
export default class FakeRedis {
  on() {
    return this;
  }

  quit = async () => 'OK';
  ping = () => this.run('ping', () => 'PONG');
  del = (key: string) =>
    this.run('del', () => Number(redisServer.entries.delete(key)));
  zcard = (key: string) => this.run('zcard', () => sortedSet(key).size);

  set = (key: string, value: string, _ex: 'EX', seconds: number, nx?: 'NX') =>
    this.run('set', () => {
      if (nx && read(key)) return null;
      redisServer.entries.set(key, {
        value,
        expiresAt: Date.now() + seconds * 1000,
      });
      return 'OK';
    });

  zrevrange = (
    key: string,
    start: number,
    stop: number,
    withScores?: 'WITHSCORES',
  ) =>
    this.run('zrevrange', () =>
      [...sortedSet(key)]
        .sort(([a, x], [b, y]) => y - x || (a < b ? 1 : -1))
        .slice(start, stop + 1)
        .flatMap(([member, score]) =>
          withScores ? [member, String(score)] : [member],
        ),
    );

  pipeline() {
    const queued: (() => unknown)[] = [];
    const pipeline = {
      zadd: (key: string, score: string, member: string) => {
        queued.push(() => {
          if (!read(key)) {
            redisServer.entries.set(key, {
              value: new Map(),
              expiresAt: Infinity,
            });
          }
          sortedSet(key).set(member, Number(score));
          return 1;
        });
        return pipeline;
      },
      expire: (key: string, seconds: number) => {
        queued.push(() => {
          const entry = read(key);
          if (entry) entry.expiresAt = Date.now() + seconds * 1000;
          return Number(!!entry);
        });
        return pipeline;
      },
      exec: () =>
        this.run('exec', () => queued.map((command) => [null, command()])),
    };
    return pipeline;
  }

  private async run<T>(name: string, command: () => T): Promise<T> {
    redisServer.commands.push(name);
    await redisServer.hold;
    if (redisServer.down) throw new Error('Connection is closed.');
    return command();
  }
}
