import {
  fetchJson,
  InvalidMiddlewareNextUrlError,
  resolveMiddlewareNextUrl,
  resolveMiddlewareNextUrlSafely,
} from './common';

describe('resolveMiddlewareNextUrl', () => {
  const middlewareUrl = 'https://mdw.example.test/api';

  it('returns null when the middleware response has no next cursor', () => {
    expect(resolveMiddlewareNextUrl(null, middlewareUrl)).toBeNull();
    expect(resolveMiddlewareNextUrl(undefined, middlewareUrl)).toBeNull();
  });

  it('resolves relative cursors on the middleware origin and path prefix', () => {
    expect(
      resolveMiddlewareNextUrl('/v3/transactions?page=2', middlewareUrl),
    ).toBe('https://mdw.example.test/api/v3/transactions?page=2');
  });

  it('resolves same-origin absolute cursors', () => {
    expect(
      resolveMiddlewareNextUrl(
        'https://mdw.example.test/api/v3/transactions?page=2',
        middlewareUrl,
      ),
    ).toBe('https://mdw.example.test/api/v3/transactions?page=2');
  });

  it('throws for off-origin cursors so callers cannot treat partial pagination as complete', () => {
    expect(() =>
      resolveMiddlewareNextUrl(
        'https://evil.example/v3/transactions',
        middlewareUrl,
      ),
    ).toThrow(InvalidMiddlewareNextUrlError);
  });

  it('throws for malformed cursors', () => {
    expect(() =>
      resolveMiddlewareNextUrl('http://[::1', middlewareUrl),
    ).toThrow(InvalidMiddlewareNextUrlError);
  });

  it('logs and returns null in safe mode for malformed cursors', () => {
    const logger = { warn: jest.fn() };

    expect(
      resolveMiddlewareNextUrlSafely(
        'http://[::1',
        middlewareUrl,
        logger,
        'test pagination',
      ),
    ).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      'test pagination: stopping pagination after invalid next URL',
      expect.any(InvalidMiddlewareNextUrlError),
    );
  });
});

describe('fetchJson', () => {
  const URL = 'https://api.example.com/data';
  const RETRY_DELAY_MS = 3_000;
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  const reply = (body: string | null, status = 200) =>
    Promise.resolve(new Response(body, { status }));
  /** Lets every retry delay pass, then returns how the call ended. */
  const settle = async <T>(request: Promise<T>) => {
    const outcome = request.then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await jest.runAllTimersAsync();
    return outcome as Promise<{ value?: T; error?: any }>;
  };

  /** A fresh copy: the module reads FETCH_JSON_TIMEOUT_MS when it loads. */
  const loadWithDefaultTimeout = async () => {
    const configured = process.env.FETCH_JSON_TIMEOUT_MS;
    delete process.env.FETCH_JSON_TIMEOUT_MS;
    try {
      let common: typeof import('./common');
      await jest.isolateModulesAsync(async () => {
        common = await import('./common');
      });
      return common.fetchJson;
    } finally {
      if (configured !== undefined) {
        process.env.FETCH_JSON_TIMEOUT_MS = configured;
      }
    }
  };

  beforeEach(() => {
    jest.useFakeTimers();
    fetchMock = jest.spyOn(global, 'fetch');
  });

  afterEach(() => {
    fetchMock.mockRestore();
    jest.useRealTimers();
  });

  it('sends the request as given and returns the parsed body', async () => {
    fetchMock.mockImplementation(() => reply('{"message":"ok"}'));
    const options = { method: 'POST', headers: { 'X-Test': '1' }, body: '{}' };

    await expect(fetchJson(URL, options)).resolves.toEqual({ message: 'ok' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      URL,
      expect.objectContaining(options),
    );
  });

  it('returns null for 204 No Content', async () => {
    fetchMock.mockImplementation(() => reply(null, 204));

    await expect(fetchJson(URL)).resolves.toBeNull();
  });

  describe('retries', () => {
    it.each<[string, () => Promise<Response>]>([
      ['a network error', () => Promise.reject(new Error('Network Error'))],
      ['a 500', () => reply('{"error":"temporary"}', 500)],
      ['a 408', () => reply('', 408)],
      ['a 429', () => reply('', 429)],
      ['a body cut off midway', () => reply('{"message":"par')],
      ['an empty body', () => reply(' ')],
    ])('%s, 3 seconds later', async (_, failure) => {
      fetchMock
        .mockImplementationOnce(failure)
        .mockImplementation(() => reply('{"message":"recovered"}'));

      const request = fetchJson(URL);
      await jest.advanceTimersByTimeAsync(RETRY_DELAY_MS - 1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      expect(await settle(request)).toEqual({
        value: { message: 'recovered' },
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('gives up after three attempts with the last failure', async () => {
      fetchMock.mockImplementation(() => reply('{"error":"down"}', 503));

      const { error } = await settle(fetchJson(URL));

      expect(error).toMatchObject({
        status: 503,
        message: expect.stringContaining('{"error":"down"}'),
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('a request the server never answers, each time after 30 seconds', async () => {
      const fetchJson = await loadWithDefaultTimeout();
      fetchMock.mockImplementation(
        (_, { signal }) =>
          new Promise((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(signal.reason)),
          ),
      );
      const request = fetchJson(URL);

      await jest.advanceTimersByTimeAsync(30_000 + RETRY_DELAY_MS - 1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      expect((await settle(request)).error).toMatchObject({
        name: 'AbortError',
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
  });

  describe('does not retry', () => {
    it.each([400, 404])('a %i', async (status) => {
      fetchMock.mockImplementation(() => reply('{"error":"no"}', status));

      expect((await settle(fetchJson(URL))).error).toMatchObject({ status });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('when the caller opted out', async () => {
      fetchMock.mockImplementation(() => reply('', 500));

      const { error } = await settle(fetchJson(URL, undefined, true));

      expect(error).toMatchObject({ status: 500 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each(['before', 'during'])(
      'a request its caller aborted %s the call',
      async (when) => {
        fetchMock.mockImplementation(
          (_, { signal }) =>
            new Promise((_resolve, reject) => {
              const abort = () => reject(signal.reason);
              if (signal.aborted) abort();
              else signal.addEventListener('abort', abort);
            }),
        );
        const caller = new AbortController();
        if (when === 'before') caller.abort();
        const request = fetchJson(URL, { signal: caller.signal });
        caller.abort();

        expect((await settle(request)).error).toMatchObject({
          name: 'AbortError',
        });
        expect(fetchMock).toHaveBeenCalledTimes(1);
      },
    );
  });
});
