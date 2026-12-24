import { BadRequestException } from '@nestjs/common';
import { MemoryAccount } from '@aeternity/aepp-sdk';
import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { AddressInfo } from 'net';
import { OAuthService } from '@/affiliation/services/oauth.service';
import { XLinkVerifierService } from './x-link-verifier.service';

const mockXApp: { id?: string; secret?: string } = {};
jest.mock('@/configs/social', () => ({
  get X_CLIENT_ID() {
    return mockXApp.id;
  },
  get X_CLIENT_SECRET() {
    return mockXApp.secret;
  },
}));

/**
 * An X account link, from the OAuth code the web app hands over to the
 * server-signed claim. X itself is a local HTTP server speaking its OAuth 2
 * and users/me API, so requests and responses cross a real socket.
 */

type Seen = {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
};
type Reply = { status: number; json?: unknown; text?: string };

const REDIRECT = 'https://superhero.com/x/callback';

describe('X account link over OAuth (e2e)', () => {
  let server: Server;
  let base: string;
  let seen: Seen[];
  let tokenReply: Reply;
  let meReply: Reply;
  const realFetch = global.fetch;
  const wallet = MemoryAccount.generate();
  const oauth = new OAuthService();
  const verifier = new XLinkVerifierService(oauth);

  const claim = () =>
    verifier.verifyClaim(wallet.address, {
      address: wallet.address,
      x_code: 'code-from-x',
      x_code_verifier: 'pkce-verifier',
      x_redirect_uri: REDIRECT,
    });

  const send = (res: ServerResponse, reply: Reply) => {
    res.statusCode = reply.status;
    if (reply.text !== undefined) {
      res.setHeader('content-type', 'text/html');
      res.end(reply.text);
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(reply.json ?? {}));
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        seen.push({
          method: req.method,
          path: req.url,
          headers: req.headers,
          body,
        });
        if (req.method === 'POST' && req.url === '/2/oauth2/token') {
          return send(res, tokenReply);
        }
        if (req.method === 'GET' && req.url.startsWith('/2/users/me')) {
          return send(res, meReply);
        }
        send(res, { status: 404, json: { title: 'Not Found' } });
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    global.fetch = ((url: string | URL, init?: RequestInit) =>
      realFetch(String(url).replace('https://api.x.com', base), init)) as any;
  });

  afterAll(async () => {
    global.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    seen = [];
    mockXApp.id = 'x-client-id';
    mockXApp.secret = 'x-client-secret';
    tokenReply = {
      status: 200,
      json: { token_type: 'bearer', access_token: 'user-access-token' },
    };
    meReply = {
      status: 200,
      json: {
        data: { id: '1234567890', name: 'elonmusk', username: 'Alice_X' },
      },
    };
    for (const level of ['warn', 'error'] as const) {
      jest.spyOn((oauth as any).logger, level).mockImplementation(() => {});
    }
  });

  describe('a successful link', () => {
    it('trades the code for a token the way X requires (PKCE, confidential client)', async () => {
      await claim();

      const token = seen.find((request) => request.path === '/2/oauth2/token');
      expect(token.headers['content-type']).toBe(
        'application/x-www-form-urlencoded',
      );
      expect(token.headers.authorization).toBe(
        `Basic ${Buffer.from('x-client-id:x-client-secret').toString('base64')}`,
      );
      expect(Object.fromEntries(new URLSearchParams(token.body))).toEqual({
        client_id: 'x-client-id',
        code: 'code-from-x',
        grant_type: 'authorization_code',
        redirect_uri: REDIRECT,
        code_verifier: 'pkce-verifier',
      });
    });

    it('reads the profile with the token it was given', async () => {
      await claim();

      const me = seen.find((request) => request.path.startsWith('/2/users/me'));
      expect(me.headers.authorization).toBe('Bearer user-access-token');
      expect(new URL(me.path, base).searchParams.get('user.fields')).toContain(
        'username',
      );
    });

    it('links the @username, lower-cased, never the display name', async () => {
      // The display name is free text; anyone can set it to another handle.
      const { value } = await claim();

      expect(value).toBe('alice_x');
    });

    it('issues a claim that only this wallet can submit, for this handle', async () => {
      const { value, verificationToken } = await claim();
      const submit = (overrides: Record<string, unknown> = {}) =>
        verifier.verifySubmit({
          address: wallet.address,
          value,
          nonce: 1,
          signature: 'checked elsewhere',
          verification_token: verificationToken,
          ...overrides,
        });

      await expect(submit()).resolves.toBeUndefined();
      await expect(
        submit({ address: MemoryAccount.generate().address }),
      ).rejects.toThrow('Verification token address mismatch');
      await expect(submit({ value: 'elonmusk' })).rejects.toThrow(
        'Verification token value mismatch',
      );
      // The claim re-pointed at another handle, keeping the server's HMAC.
      const raw = Buffer.from(verificationToken, 'base64url').toString();
      const cut = raw.lastIndexOf('.');
      const forged = Buffer.from(
        `${raw.slice(0, cut).replace(value, 'elonmusk')}${raw.slice(cut)}`,
      ).toString('base64url');
      await expect(
        submit({ value: 'elonmusk', verification_token: forged }),
      ).rejects.toThrow(BadRequestException);
    });

    it('sends no client credentials when the app is a public client', async () => {
      mockXApp.secret = undefined;

      await claim();

      expect(
        seen.find((request) => request.path === '/2/oauth2/token').headers
          .authorization,
      ).toBeUndefined();
    });
  });

  describe('a failed link', () => {
    const profileWasRead = () =>
      seen.some((request) => request.path.startsWith('/2/users/me'));

    it('refuses before calling X when no client id is configured', async () => {
      mockXApp.id = undefined;

      await expect(claim()).rejects.toThrow(
        'X OAuth client id is not configured',
      );
      expect(seen).toEqual([]);
    });

    it.each([
      [
        'a rejected code, with X’s reason',
        {
          status: 400,
          json: {
            error: 'invalid_request',
            error_description:
              'Value passed for the authorization code was invalid.',
          },
        },
        'Value passed for the authorization code was invalid.',
      ],
      [
        'a 200 without an access token',
        { status: 200, json: { token_type: 'bearer' } },
        'Failed to exchange X authorization code',
      ],
      [
        'an HTML error page from a proxy',
        { status: 502, text: '<html>Bad gateway</html>' },
        'Failed to exchange X authorization code',
      ],
    ])('stops at %s', async (_label, reply, message) => {
      tokenReply = reply;

      const failure = claim();

      await expect(failure).rejects.toThrow(BadRequestException);
      await expect(failure).rejects.toThrow(message);
      expect(profileWasRead()).toBe(false);
    });

    it.each([
      [
        'an expired token',
        {
          status: 401,
          json: { title: 'Unauthorized', detail: 'Unauthorized' },
        },
        'Unauthorized',
      ],
      [
        'a project without API v2 access',
        { status: 403, json: { title: 'Forbidden' } },
        'X returned Forbidden',
      ],
      [
        'a rate limit',
        { status: 429, json: { title: 'Too Many Requests' } },
        'Invalid or expired X access token',
      ],
      [
        'a profile without an id',
        { status: 200, json: { data: { username: 'alice_x' } } },
        'Invalid X access token',
      ],
      [
        'a profile without a username',
        { status: 200, json: { data: { id: '1', name: 'Alice' } } },
        'Unable to extract X username from OAuth profile',
      ],
      [
        'a blank username',
        { status: 200, json: { data: { id: '1', username: '  ' } } },
        'Unable to extract X username from OAuth profile',
      ],
    ])('issues no claim for %s', async (_label, reply, message) => {
      meReply = reply;

      const failure = claim();

      await expect(failure).rejects.toThrow(BadRequestException);
      await expect(failure).rejects.toThrow(message);
    });

    it('turns an unreachable X into a 400, not a crash', async () => {
      global.fetch = (async () => {
        throw new TypeError('fetch failed');
      }) as any;
      try {
        await expect(claim()).rejects.toThrow(
          'Failed to exchange X authorization code',
        );
      } finally {
        global.fetch = ((url: string | URL, init?: RequestInit) =>
          realFetch(
            String(url).replace('https://api.x.com', base),
            init,
          )) as any;
      }
    });
  });
});
