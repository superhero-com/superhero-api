import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { ServiceUnavailableException } from '@nestjs/common';
import {
  ArticleFile,
  ArticleStorage,
  articleStorageConfig,
  documentCid,
} from './article-storage.service';

const files = (text = '# Hello'): ArticleFile[] => [
  { name: 'article.md', data: Buffer.from(text) },
  { name: 'manifest.json', data: Buffer.from('{"version":1}') },
];

/** A small Kubo RPC stand-in: add (wrap-with-directory), cat and version. */
function fakeKubo() {
  const stored = new Map<string, Buffer>();
  const state = {
    malformed: false,
    lie: false,
    tamper: false,
    auth: [] as (string | undefined)[],
    params: [] as URLSearchParams[],
  };
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = new URL(req.url!, 'http://x');
    state.auth.push(req.headers.authorization);
    if (url.pathname === '/api/v0/version') return res.end('{}');
    if (url.pathname === '/api/v0/add') {
      if (state.malformed) return res.end('truncated');
      state.params.push(url.searchParams);
      const form = await new Response(Buffer.concat(chunks), {
        headers: { 'content-type': req.headers['content-type']! },
      }).formData();
      const parts: ArticleFile[] = [];
      for (const [, value] of form.entries()) {
        const file = value as File;
        parts.push({
          name: file.name as ArticleFile['name'],
          data: Buffer.from(await file.arrayBuffer()),
        });
      }
      const cid = await documentCid(parts);
      for (const part of parts) stored.set(`${cid}/${part.name}`, part.data);
      const root = state.lie ? `bafy${'q'.repeat(55)}` : cid;
      return res.end(
        [
          ...parts.map((p) => JSON.stringify({ Name: p.name, Hash: 'x' })),
          JSON.stringify({ Name: '', Hash: root }),
        ].join('\n'),
      );
    }
    if (url.pathname === '/api/v0/cat') {
      const data = stored.get(url.searchParams.get('arg')!);
      if (!data) {
        res.statusCode = 500;
        return res.end('{}');
      }
      return res.end(
        state.tamper ? Buffer.concat([data, Buffer.from('!')]) : data,
      );
    }
    res.statusCode = 404;
    res.end();
  });
  return { server, state };
}

describe('ArticleStorage', () => {
  let server: Server;
  let state: ReturnType<typeof fakeKubo>['state'];
  let storage: ArticleStorage;

  beforeAll(async () => {
    ({ server, state } = fakeKubo());
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    storage = new ArticleStorage(
      articleStorageConfig({
        NODE_ENV: 'test',
        ARTICLES_IPFS_API: `http://127.0.0.1:${port}/api/v0`,
        ARTICLES_IPFS_TOKEN: 't'.repeat(64),
      }),
    );
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));
  afterEach(() => {
    state.lie = false;
    state.tamper = false;
  });

  it('pins both files with the Shorts import options and returns the verified directory CID', async () => {
    expect(await storage.healthy()).toBe(true);
    const cid = await storage.pin(files(), 'ak_x');
    expect(cid).toBe(await documentCid(files()));
    expect(cid).toMatch(/^bafy[a-z2-7]{55}$/);
    const params = state.params.at(-1)!;
    expect(params.get('wrap-with-directory')).toBe('true');
    expect(params.get('cid-version')).toBe('1');
    expect(params.get('raw-leaves')).toBe('true');
    expect(params.get('chunker')).toBe('size-262144');
    expect(params.get('pin')).toBe('true');
    expect(state.auth.at(-1)).toBe(`Bearer ${'t'.repeat(64)}`);
    const read = await storage.read(cid);
    expect(read['article.md'].toString()).toBe('# Hello');
  });

  it('reports a truncated IPFS reply as unavailable', async () => {
    state.malformed = true;
    try {
      await expect(storage.pin(files(), 'ak_x')).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    } finally {
      state.malformed = false;
    }
  });

  it('refuses a pin reply whose CID does not match the bytes', async () => {
    state.lie = true;
    await expect(storage.pin(files('other'), 'ak_x')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('refuses a read whose bytes do not match the CID', async () => {
    const cid = await storage.pin(files('tamper'), 'ak_x');
    state.tamper = true;
    await expect(storage.read(cid)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('uses the media host over the Shorts connection when no IPFS node is set', async () => {
    const sent: any[] = [];
    const stored = files('# Host');
    const cid = await documentCid(stored);
    const transport = {
      request: jest.fn(async (target: string, body: any) => {
        sent.push({ target, body });
        if (body.operation === 'health') return { version: 1, ready: true };
        if (body.operation === 'pin')
          return { version: 1, cid, verified: true };
        return {
          version: 1,
          files: stored.map((f) => ({
            name: f.name,
            data: f.data.toString('base64'),
          })),
        };
      }),
    };
    const hosted = new ArticleStorage(
      articleStorageConfig({
        AE_NETWORK_ID: 'ae_uat',
        PROFILE_MEDIA_CONTRACT: 'ct_storage',
      }),
      transport as any,
    );
    expect(await hosted.healthy()).toBe(true);
    expect(await hosted.pin(stored, 'ak_owner')).toBe(cid);
    expect((await hosted.read(cid))['article.md'].toString()).toBe('# Host');
    expect(sent[1]).toMatchObject({
      target: '/internal/media/articles/v1',
      body: {
        version: 1,
        operation: 'pin',
        network: 'ae_uat',
        storageContract: 'ct_storage',
        owner: 'ak_owner',
      },
    });
    expect(sent[1].body.files[0]).toMatchObject({
      name: 'article.md',
      bytes: 6,
      data: Buffer.from('# Host').toString('base64'),
    });
  });

  it('fails closed with no storage and when the media host is down', async () => {
    const none = new ArticleStorage(articleStorageConfig({}));
    expect(none.configured).toBe(false);
    expect(await none.healthy()).toBe(false);
    await expect(none.pin(files(), 'ak_x')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    const down = new ArticleStorage(
      articleStorageConfig({ PROFILE_MEDIA_CONTRACT: 'ct_x' }),
      { request: jest.fn().mockRejectedValue(new Error('down')) } as any,
    );
    expect(await down.healthy()).toBe(false);
    await expect(down.pin(files(), 'ak_x')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('accepts only an HTTPS RPC endpoint, or loopback HTTP outside production', () => {
    for (const api of [
      'http://ipfs.example/api/v0',
      'https://ipfs.example/api/v1',
      'https://user:pw@ipfs.example/api/v0',
    ])
      expect(() =>
        articleStorageConfig({
          ARTICLES_IPFS_API: api,
          ARTICLES_IPFS_TOKEN: 'x',
        }),
      ).toThrow(/ARTICLES_IPFS_API/);
    expect(() =>
      articleStorageConfig({
        NODE_ENV: 'production',
        ARTICLES_IPFS_API: 'http://127.0.0.1:5001/api/v0',
      }),
    ).toThrow(/ARTICLES_IPFS_API/);
    expect(() =>
      articleStorageConfig({
        ARTICLES_IPFS_API: 'https://ipfs.example/api/v0',
      }),
    ).toThrow(/ARTICLES_IPFS_TOKEN/);
  });
});
