// Disposable storage/transfer process using the real compiled media module.
require('reflect-metadata');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { join } = require('node:path');
const root = process.env.SHORTS_TEST_INGEST_ROOT;
const media = createRequire(join(root, 'package.json'));
const dist = join(root, 'dist');
(async () => {
  assert.equal(process.env.SHORTS_TEST_PG_URL, undefined);
  const { NestFactory } = media('@nestjs/core');
  const { ShortsTransferModule } = media('./dist/shorts/shorts-transfer.module');
  const app = await NestFactory.create(ShortsTransferModule, { logger: false, rawBody: true, bodyParser: false, abortOnError: false });
  app.useBodyParser('json', { limit: '2mb', inflate: false });
  app.enableShutdownHooks();
  await app.listen(Number(process.env.SHORTS_MEDIA_TRANSFER_PORT), '127.0.0.1');
  const compiledModules = Object.keys(require.cache).filter(path => path.startsWith(dist + '/') && path.endsWith('.js')).length;
  assert.ok(compiledModules);
  assert.equal(require.extensions['.ts'], undefined);
  process.send?.({ type: 'started', runtime: { mode: 'compiled', sourceModules: 0, compiledModules } });
})().catch(error => { console.error(error); process.exit(1); });
