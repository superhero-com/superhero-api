const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
require('reflect-metadata');
const { DataSource } = require('typeorm');
const { AccountMemory } = require('@aeternity/aepp-sdk');
const { Test } = require('@nestjs/testing');
const request = require('supertest');
const {
  ProfileMedia,
  ProfileMediaCleanup,
  PostImages,
} = require('../shorts/testing/schema-migrations.cjs');
const { PROFILE_MEDIA_CONFIG } = require('./profile-media.config');
const { ProfileMediaDatabase } = require('./profile-media-database.service');
const { ProfileMediaChain } = require('./profile-media-chain.service');
const { ProfileMediaAssets } = require('./profile-media-assets.service');
const { ProfileMediaService } = require('./profile-media.service');
const { ProfileMediaGate } = require('./profile-media.controller');
const {
  ProfileMediaEdgeController,
  PROFILE_IMAGE_EDGE_PATHS,
} = require('./profile-media-edge.controller');
const { ProfileMediaRemote } = require('./profile-media-remote.service');
const { PublishedImages } = require('./published-images.service');
const { imageReference, profileImageReference } = require('./image-reference');

const url = process.env.PROFILE_MEDIA_TEST_DATABASE_URL;
const source = {
  enabled: true,
  network: 'ae_mainnet',
  contract: 'ct_test',
  scope: 'test',
  origin: 'https://dev.superhero.chat',
  publicUrl: 'https://api.dev.superhero.chat/profile-images',
};
const destination = {
  ...source,
  origin: 'https://superhero.com',
  publicUrl: 'https://api.superhero.com/profile-images',
};
const author = AccountMemory.generate().address;
const other = AccountMemory.generate().address;
const cid = (letter) => 'bafy' + letter.repeat(55);
const files = ['image.webp', 'thumb.webp', 'manifest.json'].map((name, i) => ({
  name,
  bytes: 100,
  sha256: String(i).repeat(64),
}));
const links = {};
const chain = {
  links: async (address) => (address === author ? links : {}),
  ensureProviders: async () => {},
};
const tickets = [];
const remote = {
  location: async (id, file) => {
    tickets.push({ id, file });
    return 'https://media.example/profile-images/prod/' + tickets.length;
  },
};
const stores = [];
async function catalog(config) {
  const schema = 'published_' + randomBytes(6).toString('hex');
  const db = new DataSource({
    type: 'postgres',
    url,
    extra: { options: '-c search_path=' + schema },
  });
  await db.initialize();
  await db.query('CREATE SCHEMA ' + schema);
  const record = { db, schema };
  stores.push(record);
  const runner = db.createQueryRunner();
  try {
    for (const Step of [ProfileMedia, ProfileMediaCleanup, PostImages])
      await new Step().up(runner);
    await db.query(
      'CREATE TABLE posts(sender_address text, media json, is_hidden boolean default false)',
    );
  } finally {
    await runner.release();
  }
  const mod = await Test.createTestingModule({
    controllers: [ProfileMediaEdgeController],
    providers: [
      PublishedImages,
      ProfileMediaAssets,
      { provide: PROFILE_MEDIA_CONFIG, useValue: config },
      { provide: ProfileMediaDatabase, useValue: db },
      { provide: ProfileMediaChain, useValue: chain },
      { provide: ProfileMediaRemote, useValue: remote },
    ],
  })
    .overrideGuard(ProfileMediaGate)
    .useValue({ canActivate: () => true })
    .compile();
  const app = mod.createNestApplication();
  app.setGlobalPrefix('api', { exclude: PROFILE_IMAGE_EDGE_PATHS });
  record.app = app;
  await app.init();
  return {
    db,
    http: request(app.getHttpServer()),
    published: app.get(PublishedImages),
  };
}
let dev, prod;
before(async () => {
  if (!url) return;
  const u = new URL(url);
  assert.equal(u.hostname, '127.0.0.1');
  assert.match(u.pathname, /_test$/);
  dev = await catalog(source);
  prod = await catalog(destination);
});
after(async () => {
  for (const { app, db, schema } of stores) {
    await app?.close();
    await db.query('DROP SCHEMA ' + schema + ' CASCADE');
    await db.destroy();
  }
});
const add = (db, id, role) =>
  db.query(
    `INSERT INTO profile_media_assets(scope,cid,address,role,ready,files,bytes,last_linked_at)
  VALUES($1,$2,$3,$4,true,$5,300,now())`,
    [source.scope, id, author, role, JSON.stringify(files)],
  );
const publish = (db, address, ids) =>
  db.query('INSERT INTO posts(sender_address,media) VALUES($1,$2)', [
    address,
    JSON.stringify(ids.map((id) => imageReference(id))),
  ]);
function connect(t) {
  return t.mock.method(globalThis, 'fetch', async (endpoint, options) => {
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers, undefined);
    assert.ok(endpoint.startsWith(source.publicUrl + '/published/'));
    const res = await dev.http.get(new URL(endpoint).pathname);
    return Response.json(res.body, { status: res.status });
  });
}

test(
  'four published attachments recover through local tickets without adopting the source pins',
  { skip: !url },
  async (t) => {
    const calls = connect(t);
    const ids = ['a', 'b', 'c', 'd'].map(cid);
    for (const id of ids) await add(dev.db, id, 'post');
    for (const db of [dev.db, prod.db]) await publish(db, author, ids);
    for (const id of ids) {
      const entry = await dev.http
        .get('/profile-images/published/' + id)
        .expect(200);
      assert.equal(entry.headers['cache-control'], 'no-store');
      assert.deepEqual(entry.body.files, files.slice(0, 2));
      const [image, preview] = await Promise.all(
        ['image.webp', 'thumb.webp'].map((file) =>
          prod.http
            .get('/profile-images/images/' + id + '/' + file)
            .expect(302),
        ),
      );
      assert.match(
        image.headers.location,
        /^https:\/\/media\.example\/profile-images\/prod\//,
      );
      assert.notEqual(image.headers.location, preview.headers.location);
      assert.deepEqual(
        tickets
          .filter((a) => a.id === id)
          .map((a) => a.file.name)
          .sort(),
        ['image.webp', 'thumb.webp'],
      );
    }
    assert.equal(calls.mock.callCount(), 4);
    assert.equal(
      (await prod.db.query('SELECT * FROM profile_media_assets')).length,
      0,
    );
    await prod.http.get('/profile-images/published/' + ids[0]).expect(404);
    await prod.http
      .get('/profile-images/images/' + ids[0] + '/manifest.json')
      .expect(404);
    await prod.db.query(
      'UPDATE posts SET is_hidden=true WHERE sender_address=$1',
      [author],
    );
    await prod.http
      .get('/profile-images/images/' + ids[1] + '/thumb.webp')
      .expect(404);
    await prod.db.query(
      'UPDATE posts SET is_hidden=false WHERE sender_address=$1',
      [author],
    );
    // An authoritative local tombstone blocks a previously cached hit.
    await add(prod.db, ids[0], 'post');
    await prod.db.query(
      'UPDATE profile_media_assets SET ready=false,deleted_at=now() WHERE cid=$1',
      [ids[0]],
    );
    await prod.http
      .get('/profile-images/images/' + ids[0] + '/thumb.webp')
      .expect(404);
    assert.equal(calls.mock.callCount(), 4);
  },
);

test(
  'a reservation, a preview, and a different sender do not authorize a post',
  { skip: !url },
  async (t) => {
    connect(t);
    const id = cid('e');
    await add(dev.db, id, 'post');
    await publish(dev.db, other, [id]);
    await dev.db.query('INSERT INTO posts VALUES($1,$2)', [
      author,
      JSON.stringify([imageReference(id, true)]),
    ]);
    await dev.http.get('/profile-images/published/' + id).expect(404);
    await publish(dev.db, author, [id]);
    await dev.db.query(
      'UPDATE posts SET is_hidden=true WHERE sender_address=$1',
      [author],
    );
    await dev.http.get('/profile-images/published/' + id).expect(404);
    await dev.db.query(
      'UPDATE posts SET is_hidden=false WHERE sender_address=$1',
      [author],
    );
    await publish(prod.db, other, [id]);
    await prod.http
      .get('/profile-images/images/' + id + '/image.webp')
      .expect(404);
    for (const field of ['cleanup_requested_at', 'replaced_at', 'deleted_at']) {
      await dev.db.query(
        'UPDATE profile_media_assets SET ' + field + '=now() WHERE cid=$1',
        [id],
      );
      await dev.http.get('/profile-images/published/' + id).expect(404);
      await dev.db.query(
        'UPDATE profile_media_assets SET ' + field + '=NULL WHERE cid=$1',
        [id],
      );
    }
    await dev.db.query(
      'UPDATE profile_media_assets SET last_linked_at=NULL WHERE cid=$1',
      [id],
    );
    await dev.http.get('/profile-images/published/' + id).expect(404);
  },
);

test(
  'only the current AddressLink owner and role receive production profile URLs',
  { skip: !url },
  async (t) => {
    connect(t);
    const avatar = cid('f'),
      cover = cid('g');
    await add(dev.db, avatar, 'avatar');
    await add(dev.db, cover, 'cover');
    links.avatar = profileImageReference(avatar);
    links.cover = profileImageReference(cover);
    const service = new ProfileMediaService(
      prod.db,
      {},
      chain,
      destination,
      prod.published,
    );
    const profile = await service.images(author);
    assert.equal(
      profile.avatarurl,
      destination.publicUrl + '/images/' + avatar + '/image.webp',
    );
    assert.equal(
      profile.cover_thumbnail_url,
      destination.publicUrl + '/images/' + cover + '/thumb.webp',
    );
    const swapped = new ProfileMediaService(
      prod.db,
      {},
      { links: async () => ({ avatar: links.cover }) },
      destination,
      prod.published,
    );
    assert.equal((await swapped.images(author)).avatar_cid, null);
    assert.equal((await swapped.images(other)).avatar_cid, null);
    delete links.cover;
    await prod.http
      .get('/profile-images/images/' + cover + '/image.webp')
      .expect(404);
    await dev.http.get('/profile-images/published/' + cover).expect(404);
  },
);

test('malformed or cross-scope responses cannot produce a delivery ticket', async (t) => {
  const id = cid('h');
  const metadata = {
    cid: id,
    network: source.network,
    contract: source.contract,
    address: author,
    role: 'avatar',
    files: files.slice(0, 2),
  };
  const linked = { links: async () => ({ avatar: profileImageReference(id) }) };
  const stub = t.mock.method(globalThis, 'fetch', async () =>
    Response.json(metadata),
  );
  const reader = (config) => new PublishedImages({}, linked, config);
  for (const cfg of [
    source,
    { ...destination, network: 'ae_uat' },
    { ...destination, enabled: false },
    { ...destination, origin: 'https://other.example' },
    { ...destination, publicUrl: 'https://other.example' },
  ]) {
    assert.equal(await reader(cfg).recover(id), undefined);
  }
  assert.equal(await reader(destination).recover('../other'), undefined);
  assert.equal(stub.mock.callCount(), 0);
  for (const patch of [
    { contract: 'ct_other' },
    { network: 'ae_uat' },
    { cid: cid('i') },
    { address: 'invalid' },
    { role: 'cover' },
    { files: [files[0], files[0]] },
    { files: [files[0], { ...files[1], bytes: 999999 }] },
    { files: [{ ...files[0], sha256: 'bad' }, files[1]] },
    { junk: 'x'.repeat(2049) },
  ]) {
    stub.mock.mockImplementation(async () =>
      Response.json({ ...metadata, ...patch }),
    );
    assert.equal(await reader(destination).recover(id), undefined);
  }
  stub.mock.mockImplementation(async () => {
    throw new Error('offline');
  });
  assert.equal(await reader(destination).recover(id), undefined);
});

test(
  'ordinary local reads remain independent of source availability',
  { skip: !url },
  async (t) => {
    const id = cid('j');
    const offline = t.mock.method(globalThis, 'fetch', async () => {
      throw new Error('offline');
    });
    const path = '/profile-images/images/' + id + '/image.webp';
    await prod.http.get(path).expect(404);
    await prod.http.get(path).expect(404);
    assert.equal(offline.mock.callCount(), 1);
    await add(prod.db, id, 'post');
    await prod.http.get(path).expect(302);
    assert.equal(offline.mock.callCount(), 1);
  },
);
