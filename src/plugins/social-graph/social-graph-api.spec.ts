import { Test } from '@nestjs/testing';
import { ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { SocialGraphController } from './social-graph.controller';
import { SocialGraphService } from './social-graph.service';
import { SocialGraphQueryService } from './social-graph-query.service';
import { ProfileReadService } from '@/profile/services/profile-read.service';
import { SocialGraphReader } from './social-graph-reader';

describe('Social graph API', () => {
  it('validates the real HTTP precheck route before touching the node', async () => {
    const policy = jest.fn().mockResolvedValue({ block_hash: 'mh_abc' });
    const simulate = jest
      .fn()
      .mockResolvedValue({ advisory: true, simulation: 'passed' });
    const module = await Test.createTestingModule({
      controllers: [SocialGraphController],
      providers: [
        {
          provide: SocialGraphService,
          useValue: { getReader: () => ({ precheck: simulate, policy }) },
        },
        { provide: SocialGraphQueryService, useValue: {} },
        { provide: ProfileReadService, useValue: {} },
      ],
    }).compile();
    const app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
    try {
      await request(app.getHttpServer())
        .get('/api/social-graph/policy')
        .expect(200, { block_hash: 'mh_abc' });
      expect(policy).toHaveBeenCalledWith('top');
      for (const body of [
        { action: 'freeze', from: 'ak_a', to: 'ak_b' },
        { action: 'follow', from: 'invalid', to: 'ak_b' },
        { action: 'follow', from: 'ak_a', to: 'ak_b', contract: 'ct_injected' },
      ])
        await request(app.getHttpServer())
          .post('/api/social-graph/precheck')
          .send(body)
          .expect(400);
      expect(simulate).not.toHaveBeenCalled();
      await request(app.getHttpServer())
        .post('/api/social-graph/precheck')
        .send({ action: 'follow', from: 'ak_a', to: 'ak_b' })
        .expect(204);
      expect(simulate).toHaveBeenCalledWith('follow', 'ak_a', 'ak_b');
      for (const [reason, status] of [
        ['FROZEN', 409],
        ['LOW_BALANCE', 409],
        ['INSUFFICIENT_NETWORK_FUNDS', 422],
        ['BLOCKED', 403],
        ['FOLLOW_COOLDOWN', 429],
      ] as const) {
        simulate.mockResolvedValue({ reason, suggested_http_status: status });
        await request(app.getHttpServer())
          .post('/api/social-graph/precheck')
          .send({ action: 'follow', from: 'ak_a', to: 'ak_b' })
          .expect(status, {
            statusCode: status,
            error: reason,
            message: reason,
          });
      }
      await request(app.getHttpServer())
        .post('/api/social-graph/v2/precheck')
        .send({ action: 'follow', from: 'ak_a', to: 'ak_b' })
        .expect(404);
    } finally {
      await app.close();
    }
  });
  it('publishes explicit response schemas and validates profile ordering/fallback shape', async () => {
    const profiles = {
      getProfilesByAddresses: jest
        .fn()
        .mockResolvedValue([
          { address: 'ak_b', public_name: 'B', profile: { fullname: 'B' } },
        ]),
    };
    const scope = { network: 'ae_dev', contract: 'ct_test', generation: '1' };
    const queries = {
      ready: async () => scope,
      counts: jest.fn().mockResolvedValue({
        ...scope,
        address: 'ak_c',
        followers: '1',
        completed_height: '99',
      }),
      connections: async () => ({
        ...scope,
        account: 'ak_c',
        addresses: ['ak_a', 'ak_b'],
        next_cursor: null,
      }),
    };
    const graph = {
      getReader: () => ({ identity: scope, verifyIdentity: async () => {} }),
    };
    const m = await Test.createTestingModule({
      controllers: [SocialGraphController],
      providers: [
        { provide: SocialGraphService, useValue: graph },
        { provide: SocialGraphQueryService, useValue: queries },
        { provide: ProfileReadService, useValue: profiles },
      ],
    }).compile();
    const app = m.createNestApplication();
    try {
      const doc = SwaggerModule.createDocument(
        app,
        new DocumentBuilder().setTitle('test').build(),
      );
      for (const [path, method] of [
        ['status', 'get'],
        ['counts', 'get'],
        ['connections', 'get'],
        ['page', 'get'],
        ['policy', 'get'],
        ['relationship', 'get'],
      ])
        expect(
          doc.paths[`/social-graph/${path}`][method].responses['200'].content[
            'application/json'
          ].schema.$ref,
        ).toMatch(/Graph/);
      expect(doc.paths['/social-graph/precheck'].post.responses).toMatchObject({
        204: { description: 'Advisory simulation passed.' },
        422: {
          content: {
            'application/json': {
              example: { error: 'INSUFFICIENT_NETWORK_FUNDS' },
            },
          },
        },
      });
      for (const route of ['followers', 'following']) {
        const params = doc.paths[`/social-graph/${route}`].get
          .parameters as any[];
        expect(params.find((p) => p.name === 'address').required).toBe(true);
        for (const name of ['search', 'cursor', 'limit'])
          expect(params.find((p) => p.name === name).required).toBe(false);
      }
      expect(Object.keys(doc.paths).some((path) => path.includes('/v2'))).toBe(
        false,
      );
      const page = await m
        .get(SocialGraphController)
        .connections('ak_c', 'followers', 20);
      expect(page.items.map((i) => i.address)).toEqual(['ak_a', 'ak_b']);
      expect(page.items[0]).toMatchObject({
        public_name: 'ak_a',
        profile: { site: null },
      });
      expect(profiles.getProfilesByAddresses).toHaveBeenCalledTimes(1);
      await app.init();
      const response = await request(app.getHttpServer())
        .get('/social-graph/followers?address=ak_c&limit=20')
        .expect(200);
      expect(Object.keys(response.body).sort()).toEqual([
        'items',
        'next_cursor',
      ]);
      expect(response.body.items.map((i) => i.address)).toEqual([
        'ak_a',
        'ak_b',
      ]);
      await request(app.getHttpServer())
        .get('/social-graph/following?address=ak_c&limit=20')
        .expect(200);
    } finally {
      await app.close();
    }
  });
  it('serves mutual follows as profiles with their Nostr keys', async () => {
    const scope = { network: 'ae_dev', contract: 'ct_test', generation: '1' };
    const mutual = jest.fn().mockResolvedValue({
      friends: [
        { address: 'ak_a', nostr_pubkey: null },
        { address: 'ak_b', nostr_pubkey: 'ab'.repeat(32) },
      ],
      next_cursor: 'next',
    });
    const m = await Test.createTestingModule({
      controllers: [SocialGraphController],
      providers: [
        {
          provide: SocialGraphService,
          useValue: {
            getReader: () => ({
              identity: scope,
              verifyIdentity: async () => {},
            }),
          },
        },
        {
          provide: SocialGraphQueryService,
          useValue: { ready: async () => scope, mutual },
        },
        {
          provide: ProfileReadService,
          useValue: {
            getProfilesByAddresses: async () => [
              { address: 'ak_b', public_name: 'B', profile: { fullname: 'B' } },
            ],
          },
        },
      ],
    }).compile();
    const app = m.createNestApplication();
    try {
      const doc = SwaggerModule.createDocument(
        app,
        new DocumentBuilder().setTitle('test').build(),
      );
      const route: any = doc.paths['/social-graph/mutual'].get;
      expect(
        route.responses['200'].content['application/json'].schema.$ref,
      ).toMatch(/SocialGraphMutualPageDto/);
      expect(
        (doc.components!.schemas!.SocialGraphMutualAccountDto as any)
          .properties,
      ).toHaveProperty('nostr_pubkey');
      await app.init();
      const response = await request(app.getHttpServer())
        .get('/social-graph/mutual?address=ak_c&limit=50&cursor=prev')
        .expect(200);
      expect(mutual).toHaveBeenCalledWith(scope, 'ak_c', 50, 'prev');
      expect(response.body).toEqual({
        items: [
          expect.objectContaining({
            address: 'ak_a',
            public_name: 'ak_a',
            nostr_pubkey: null,
          }),
          {
            address: 'ak_b',
            public_name: 'B',
            profile: { fullname: 'B' },
            nostr_pubkey: 'ab'.repeat(32),
          },
        ],
        next_cursor: 'next',
      });
    } finally {
      await app.close();
    }
  });
  it('simulates without caller funding, pins nonce/policy/state and returns actionable aborts', async () => {
    const top = 'mh_abc';
    const dry = jest.fn().mockResolvedValue({
      results: [
        {
          result: 'ok',
          callObj: {
            returnType: 'revert',
            returnValue: 'cb_reason',
            gasUsed: 25,
          },
        },
      ],
    });
    const account = jest.fn().mockResolvedValue({ kind: 'basic', nonce: 12 });
    const node: any = {
      getTopHeader: jest.fn().mockResolvedValue({ hash: top, height: 100 }),
      getAccountByPubkeyAndHash: account,
      protectedDryRunTxs: dry,
    };
    const reader = new SocialGraphReader(node, {
      network: 'ae_dev',
      contract: 'ct_abc',
    });
    const policy = jest
      .fn()
      .mockResolvedValue({ decodedResult: [{}, 3n, null] });
    (reader as any).contract = Promise.resolve({
      _name: 'SocialContract',
      _calldata: {
        encode: () => 'cb_encoded',
        decodeFateString: () => 'LOW_BALANCE',
      },
      get_policy: policy,
    });
    expect(await reader.precheck('follow', 'ak_a', 'ak_b')).toMatchObject({
      advisory: true,
      simulation: 'rejected',
      reason: 'LOW_BALANCE',
      config_version: '3',
      suggested_http_status: 409,
    });
    expect(dry.mock.calls[0][0]).toEqual({
      top,
      accounts: [],
      txs: [
        {
          callReq: {
            contract: 'ct_abc',
            caller: 'ak_a',
            calldata: 'cb_encoded',
            nonce: 13,
            gas: 1500000,
            abiVersion: 3,
            context: { stateful: false },
          },
        },
      ],
    });
    expect(account).toHaveBeenCalledWith('ak_a', top);
    expect(policy).toHaveBeenCalledWith({ top, callStatic: true });
    expect(node.getTopHeader).toHaveBeenCalledTimes(1);
    await expect(reader.precheck('freeze', 'ak_a', 'ak_b')).rejects.toThrow(
      'Invalid',
    );
  });
  it('answers 422 only for the node insufficient-funds dry-run error and 503 for other failures', async () => {
    const dry = jest.fn();
    const reader = new SocialGraphReader(
      {
        getTopHeader: async () => ({ hash: 'mh_abc', height: 100 }),
        getAccountByPubkeyAndHash: async () => ({
          kind: 'basic',
          nonce: 12,
          balance: 0n,
        }),
        protectedDryRunTxs: dry,
      } as any,
      { network: 'ae_dev', contract: 'ct_abc' },
    );
    (reader as any).contract = Promise.resolve({
      _name: 'SocialContract',
      _calldata: { encode: () => 'cb_encoded' },
      get_policy: async () => ({
        decodedResult: [{ minimum_balance: 0n }, 3n, null],
      }),
    });
    const module = await Test.createTestingModule({
      controllers: [SocialGraphController],
      providers: [
        { provide: SocialGraphService, useValue: { getReader: () => reader } },
        { provide: SocialGraphQueryService, useValue: {} },
        { provide: ProfileReadService, useValue: {} },
      ],
    }).compile();
    const app = module.createNestApplication();
    try {
      await app.init();
      const precheck = () =>
        request(app.getHttpServer())
          .post('/social-graph/precheck')
          .send({ action: 'follow', from: 'ak_a', to: 'ak_b' });
      const insufficientFunds = {
        type: 'contract_call',
        result: 'error',
        reason: 'Internal error:\n  insufficient_funds\n',
      };
      dry.mockResolvedValueOnce({ results: [insufficientFunds] });
      await precheck().expect(422, {
        statusCode: 422,
        error: 'INSUFFICIENT_NETWORK_FUNDS',
        message: 'INSUFFICIENT_NETWORK_FUNDS',
      });
      const unavailable = {
        statusCode: 503,
        error: 'Service Unavailable',
        message:
          'Graph simulation unavailable; retry with the wallet before signing',
      };
      for (const results of [
        [{ ...insufficientFunds, reason: 'timeout' }],
        [{ ...insufficientFunds, type: 'spend' }],
        [insufficientFunds, insufficientFunds],
      ]) {
        dry.mockResolvedValueOnce({ results });
        await precheck().expect(503, unavailable);
      }
      dry.mockRejectedValueOnce(new Error('Upstream private diagnostic'));
      await precheck().expect(503, unavailable);
    } finally {
      await app.close();
    }
  });
});
