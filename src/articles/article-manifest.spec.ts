import { NotFoundException } from '@nestjs/common';
import { buildManifest, readDocument } from './article-manifest';
import { sha256 } from './article-storage.service';

const network = 'ae_uat';
function files(
  overrides: Record<string, unknown>,
  markdown = Buffer.from('Café'),
) {
  const manifest = buildManifest({
    owner: 'ak_writer',
    network,
    title: 'Title',
    language: 'fr',
    cover: null,
    images: [],
    supersedes: null,
    body: {
      name: 'article.md',
      bytes: markdown.length,
      sha256: sha256(markdown),
    },
  });
  return {
    'article.md': markdown,
    'manifest.json': Buffer.from(JSON.stringify({ ...manifest, ...overrides })),
  };
}

describe('article documents', () => {
  it('uses UTF-8 bytes and accepts the writer format', () => {
    expect(readDocument(files({}), network).body).toBe('Café');
  });

  it.each([
    { network: 'ae_mainnet' },
    { body: { name: 'other', bytes: 5, sha256: sha256(Buffer.from('Café')) } },
    { language: ['en'] },
    { owner: ['ak_writer'] },
    { supersedes: ['1_v3'] },
    { images: null },
    { images: ['unused'] },
    { cover: 'ipfs:superhero:images:bafy' + 'a'.repeat(55) },
  ])('rejects an inconsistent manifest %j', (overrides) => {
    expect(() => readDocument(files(overrides), network)).toThrow(
      NotFoundException,
    );
  });

  it('keeps only the fields of the format', () => {
    const plain = readDocument(files({}), network).manifest;
    const padded = readDocument(
      files({ extra: [[]], body: { ...plain.body, extra: [[]] } }),
      network,
    );

    expect(padded.manifest).toEqual(plain);
    expect(plain).toEqual(JSON.parse(String(files({})['manifest.json'])));
  });

  it('rejects invalid UTF-8 even with a matching checksum', () => {
    expect(() => readDocument(files({}, Buffer.from([0xff])), network)).toThrow(
      NotFoundException,
    );
  });
});
