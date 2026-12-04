require('reflect-metadata');
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('the full API module graph excludes Shorts integrations when required settings are absent', async () => {
  const saved = { ...process.env };
  try {
    for (const key of Object.keys(process.env)) if (key.startsWith('SHORTS_')) delete process.env[key];
    Object.assign(process.env, { ENABLE_SHORTS: 'true', AE_NETWORK_ID: 'ae_mainnet', PROFILE_MEDIA_ENABLED: 'false' });
    const { AppModule } = require('../app.module');
    const visited = new Set();
    const names = new Set();
    async function visit(entry) {
      const value = await entry;
      if (!value || visited.has(value)) return;
      visited.add(value);
      if (value.forwardRef) return visit(value.forwardRef());
      const module = value.module || value;
      names.add(module.name);
      for (const imported of [...(Reflect.getMetadata('imports', module) || []), ...(value.imports || [])]) await visit(imported);
    }
    await visit(AppModule);
    for (const name of ['ShortsTestnetModule', 'ShortsIndexModule', 'ShortsTipsModule', 'ShortsPluginModule', 'ShortsCoreModule', 'ShortsServiceModule', 'ShortsPrivateObjectsModule'])
      assert.equal(names.has(name), false, name + ' must remain unloaded');
    for (const name of ['SocialGraphModule', 'SocialTippingPluginModule', 'ProfileModule', 'PostModule'])
      assert.equal(names.has(name), true, name + ' must remain registered');
  } finally { process.env = saved; }
});
