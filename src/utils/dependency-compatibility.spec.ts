import { createRequire } from 'node:module';
import express from 'express';
import request from 'supertest';
import multer from 'multer';
import { v4, v5, validate } from 'uuid';
import * as argon2 from 'argon2';
import qs from 'qs';
import uri from 'fast-uri';
import { Test } from '@nestjs/testing';
import {
  Args,
  Field,
  GraphQLModule,
  ObjectType,
  Query,
  Resolver,
} from '@nestjs/graphql';
import { ApolloDriver, ApolloDriverConfig } from '@nestjs/apollo';
import { PASSWORD_HASH_OPTIONS } from '../affiliation/services/affiliation-dashboard-auth.service';

@ObjectType()
class CompatItem {
  @Field()
  name: string;
}

@Resolver(() => CompatItem)
class CompatResolver {
  @Query(() => CompatItem)
  compatItem(@Args('name') name: string): CompatItem {
    return { name };
  }
}

describe('Security dependency override compatibility', () => {
  it('preserves UUID consumers and deterministic namespace identifiers', () => {
    expect(validate(v4())).toBe(true);
    expect(v5('www.example.com', v5.DNS)).toBe(
      '2ed6657d-e927-568b-95e1-2665a8aea6a2',
    );
    for (const consumer of ['bull', '@metamask/utils', 'typeorm']) {
      const uuid = createRequire(require.resolve(consumer))('uuid');
      expect(validate(uuid.v4())).toBe(true);
    }
  });
  it('verifies hashes stored by argon2 0.28 and hashes with their parameters', async () => {
    // Made by argon2 0.28.7 with the dashboard's options.
    const stored =
      '$argon2id$v=19$m=4096,t=3,p=1$QUtpyTvXAuQ3Y8F3BDtBTg$0h11Re0cIfz1r2tNnwM9RCfn1VR4xMHabaX0C+Hyi+s';
    expect(await argon2.verify(stored, 'disposable-test-input')).toBe(true);
    expect(await argon2.verify(stored, 'different-input')).toBe(false);
    const hash = await argon2.hash(
      'disposable-test-input',
      PASSWORD_HASH_OPTIONS,
    );
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=4096,t=3,p=1\$/);
    expect(await argon2.verify(hash, 'disposable-test-input')).toBe(true);
  });
  it('retains multipart upload and file-size rejection behavior', async () => {
    const app = express();
    app.post(
      '/upload',
      multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 16 },
      }).single('file'),
      (req: any, res) =>
        res.json({ name: req.body.name, file: req.file.buffer.toString() }),
    );
    app.use((error: any, _req: any, res: any, _next: any) => {
      void _req;
      void _next;
      res.status(400).json({ code: error.code });
    });
    await request(app)
      .post('/upload')
      .field('name', 'fixture')
      .attach('file', Buffer.from('ok'), 'a.txt')
      .expect(200, { name: 'fixture', file: 'ok' });
    await request(app)
      .post('/upload')
      .attach('file', Buffer.alloc(17), 'a.txt')
      .expect(400, { code: 'LIMIT_FILE_SIZE' });
  });
  it('retains the parser APIs used by the existing application and tooling', () => {
    expect(qs.parse('limit=20&filter[account]=ak_abc')).toEqual({
      limit: '20',
      filter: { account: 'ak_abc' },
    });
    const yaml3 = createRequire(require.resolve('@istanbuljs/load-nyc-config'))(
      'js-yaml',
    );
    const yaml4 = createRequire(require.resolve('cosmiconfig'))('js-yaml');
    expect(yaml3.safeLoad('settings: [one, two]')).toEqual({
      settings: ['one', 'two'],
    });
    expect(yaml4.load('settings: [one, two]')).toEqual({
      settings: ['one', 'two'],
    });
    const yaml5 = createRequire(require.resolve('@nestjs/swagger'))('js-yaml');
    const openApi = { paths: { '/x': { get: { tags: ['a'] } } } };
    expect(
      yaml5.load(yaml5.dump(openApi, { skipInvalid: true, noRefs: true })),
    ).toEqual(openApi);
    expect(uri.serialize(uri.parse('https://example.com/path?x=1'))).toBe(
      'https://example.com/path?x=1',
    );
  });
  it('serves code-first GraphQL queries through @nestjs/graphql', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        GraphQLModule.forRoot<ApolloDriverConfig>({
          driver: ApolloDriver,
          autoSchemaFile: true,
        }),
      ],
      providers: [CompatResolver],
    }).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    try {
      await request(app.getHttpServer())
        .post('/graphql')
        .send({ query: '{ compatItem(name: "fixture") { name } }' })
        .expect(200, { data: { compatItem: { name: 'fixture' } } });
    } finally {
      await app.close();
    }
  });
});
