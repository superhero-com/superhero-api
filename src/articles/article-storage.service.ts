import {
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { importer } from 'ipfs-unixfs-importer';
import { fixedSize } from 'ipfs-unixfs-importer/chunker';
import { balanced } from 'ipfs-unixfs-importer/layout';
import {
  SHORTS_IPFS_CHUNK_BYTES,
  SHORTS_IPFS_FILE_MAX_LINKS,
  SHORTS_IPFS_IMPORT_OPTIONS,
} from '@/shorts/shorts-ipfs-import-profile';
import { ShortsServiceTransport } from '@/shorts/shorts-service-transport';
import { articleCid } from './article-reference';
import { ARTICLE_DOCUMENT_MAX_BYTES } from './articles.constants';

export const ARTICLE_STORAGE_CONFIG = Symbol('ARTICLE_STORAGE_CONFIG');

export interface ArticleFile {
  name: 'article.md' | 'manifest.json';
  data: Buffer;
}

export interface ArticleStorageConfig {
  network: string;
  /** Kubo RPC `/api/v0` endpoint the API writes to directly, when set. */
  ipfsApi?: string;
  ipfsToken?: string;
  /** Scope sent to the media host, the same one profile images use. */
  storageContract?: string;
}

const FILE_NAMES = ['article.md', 'manifest.json'] as const;
// The same CID-affecting options Shorts packages use.
const ADD_OPTIONS = {
  ...SHORTS_IPFS_IMPORT_OPTIONS,
  'wrap-with-directory': 'true',
  pin: 'true',
};

export const sha256 = (data: Buffer) =>
  createHash('sha256').update(data).digest('hex');

/**
 * The directory CID IPFS gives `article.md` + `manifest.json`, computed
 * locally with the Shorts import profile, so neither a pin reply nor a read
 * is trusted without matching the bytes.
 */
export async function documentCid(files: ArticleFile[]): Promise<string> {
  let cid = '';
  for await (const entry of importer(
    files.map((file) => ({ path: file.name, content: file.data })),
    { put: async (key) => key },
    {
      cidVersion: 1,
      rawLeaves: true,
      wrapWithDirectory: true,
      reduceSingleLeafToSelf: true,
      chunker: fixedSize({ chunkSize: SHORTS_IPFS_CHUNK_BYTES }),
      layout: balanced({ maxChildrenPerNode: SHORTS_IPFS_FILE_MAX_LINKS }),
    },
  ))
    if (!entry.path) cid = entry.cid.toString();
  return cid;
}

const unavailable = () =>
  new ServiceUnavailableException('Article storage is unavailable');

/** `ARTICLES_IPFS_API` must be HTTPS, or loopback HTTP outside production. */
export function articleStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
): ArticleStorageConfig {
  const network = env.AE_NETWORK_ID || 'ae_mainnet';
  const storageContract =
    env.PROFILE_MEDIA_STORAGE_CONTRACT || env.PROFILE_MEDIA_CONTRACT || '';
  const api = (env.ARTICLES_IPFS_API || '').trim().replace(/\/$/, '');
  if (!api) return { network, storageContract: storageContract || undefined };
  const url = new URL(api);
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/api/v0' ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && local && env.NODE_ENV !== 'production')
    )
  )
    throw new Error(
      'ARTICLES_IPFS_API must be an HTTPS Kubo RPC URL ending in /api/v0',
    );
  const ipfsToken = env.ARTICLES_IPFS_TOKEN?.trim() || undefined;
  if (!ipfsToken && !local)
    throw new Error('ARTICLES_IPFS_TOKEN is required for remote IPFS');
  return { network, ipfsApi: api, ipfsToken, storageContract };
}

/**
 * Pins and reads article documents. Writes go to the configured IPFS node, or
 * otherwise to the media host over the signed Shorts service connection, the
 * same host that pins reels and images. With neither, articles are read-only
 * unavailable and publishing fails closed.
 */
@Injectable()
export class ArticleStorage {
  private lastHealth?: { until: number; ready: Promise<boolean> };

  constructor(
    @Inject(ARTICLE_STORAGE_CONFIG)
    private readonly config: ArticleStorageConfig,
    @Optional() private readonly transport?: ShortsServiceTransport,
  ) {}

  get network(): string {
    return this.config.network;
  }

  get configured(): boolean {
    return (
      !!this.config.ipfsApi ||
      (!!this.transport && !!this.config.storageContract)
    );
  }

  healthy(): Promise<boolean> {
    if (!this.configured) return Promise.resolve(false);
    if (!this.lastHealth || this.lastHealth.until < Date.now())
      this.lastHealth = {
        until: Date.now() + 10_000,
        ready: this.probe().catch(() => false),
      };
    return this.lastHealth.ready;
  }

  private async probe(): Promise<boolean> {
    if (this.config.ipfsApi) {
      const response = await this.kubo('version', undefined, 5000);
      return response.ok;
    }
    return (await this.host('health', {}, 5000)).ready === true;
  }

  /** Pins both files in one directory and returns its CID. */
  async pin(files: ArticleFile[], owner: string): Promise<string> {
    this.assertFiles(files);
    let cid: unknown;
    if (this.config.ipfsApi) {
      const form = new FormData();
      for (const file of files)
        form.append('file', new Blob([new Uint8Array(file.data)]), file.name);
      const response = await this.kubo(
        'add?' + new URLSearchParams(ADD_OPTIONS),
        form,
        60_000,
      );
      if (!response.ok) throw unavailable();
      const rows = (await this.bounded(response, 16_384))
        .toString('utf8')
        .trim()
        .split('\n')
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            throw unavailable();
          }
        });
      cid = rows.length === files.length + 1 ? rows.at(-1)?.Hash : undefined;
    } else {
      const result = await this.host(
        'pin',
        {
          owner,
          files: files.map((file) => ({
            name: file.name,
            bytes: file.data.length,
            sha256: sha256(file.data),
            data: file.data.toString('base64'),
          })),
        },
        100_000,
      );
      cid = result.verified === true ? result.cid : undefined;
    }
    if (!articleCid(cid) || cid !== (await documentCid(files)))
      throw unavailable();
    return cid;
  }

  /** Both files of a pinned document. IPFS checks the bytes against the CID. */
  async read(cid: string): Promise<Record<ArticleFile['name'], Buffer>> {
    if (!articleCid(cid)) throw unavailable();
    const out = {} as Record<ArticleFile['name'], Buffer>;
    if (this.config.ipfsApi) {
      for (const name of FILE_NAMES) {
        const response = await this.kubo(
          `cat?arg=${encodeURIComponent(`${cid}/${name}`)}`,
          undefined,
          20_000,
        );
        if (!response.ok) throw unavailable();
        out[name] = await this.bounded(response, ARTICLE_DOCUMENT_MAX_BYTES);
      }
      return this.verified(cid, out);
    }
    const result = await this.host('read', { cid }, 20_000);
    if (
      !Array.isArray(result.files) ||
      result.files.length !== FILE_NAMES.length
    )
      throw unavailable();
    let total = 0;
    for (const file of result.files) {
      if (!FILE_NAMES.includes(file?.name) || typeof file.data !== 'string')
        throw unavailable();
      out[file.name as ArticleFile['name']] = Buffer.from(file.data, 'base64');
      total += out[file.name as ArticleFile['name']].length;
    }
    if (!out['article.md'] || !out['manifest.json']) throw unavailable();
    if (total > ARTICLE_DOCUMENT_MAX_BYTES) throw unavailable();
    return this.verified(cid, out);
  }

  private async verified(
    cid: string,
    out: Record<ArticleFile['name'], Buffer>,
  ) {
    const files = FILE_NAMES.map((name) => ({ name, data: out[name] }));
    if (
      files.reduce((sum, file) => sum + file.data.length, 0) >
        ARTICLE_DOCUMENT_MAX_BYTES ||
      (await documentCid(files)) !== cid
    )
      throw unavailable();
    return out;
  }

  private assertFiles(files: ArticleFile[]) {
    if (
      files.length !== 2 ||
      files.some((file, i) => file.name !== FILE_NAMES[i]) ||
      files.reduce((sum, file) => sum + file.data.length, 0) >
        ARTICLE_DOCUMENT_MAX_BYTES
    )
      throw new Error('Invalid article document');
  }

  private async host(operation: string, data: object, timeout: number) {
    if (!this.transport || !this.config.storageContract) throw unavailable();
    let result: any;
    try {
      result = await this.transport.request(
        '/internal/media/articles/v1',
        {
          version: 1,
          operation,
          network: this.config.network,
          storageContract: this.config.storageContract,
          ...data,
        },
        undefined,
        timeout,
      );
    } catch {
      throw unavailable();
    }
    if (result?.version !== 1) throw unavailable();
    return result;
  }

  private async kubo(path: string, body: FormData | undefined, ms: number) {
    const headers = new Headers();
    if (this.config.ipfsToken)
      headers.set('Authorization', `Bearer ${this.config.ipfsToken}`);
    try {
      return await fetch(`${this.config.ipfsApi}/${path}`, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(ms),
      });
    } catch {
      throw unavailable();
    }
  }

  private async bounded(response: Response, max: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    if (!response.body) return Buffer.alloc(0);
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > max) throw unavailable();
        chunks.push(Buffer.from(chunk));
      }
    } catch {
      throw unavailable();
    }
    return Buffer.concat(chunks);
  }
}
