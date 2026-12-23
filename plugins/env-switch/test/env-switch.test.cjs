'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

const pkg = { scripts: { start: 'expo start', web: 'expo start --web', test: 'node --test', 'format:check': 'prettier --check .', deploy: 'node deploy.mjs' } };
const corralFor = (extra = {}) => {
  const corral = fakeCorral({ fleet: [{ name: 'app', dir: '/w/app', cloned: true, enabled: true }], files: { '/w/app/package.json': JSON.stringify(extra.pkg || pkg) } });
  corral.vault = { keys: async () => ({ SUPABASE_URL: { secret: false, envs: ['dev', 'staging', 'prod'] }, POSTHOG: { secret: false, envs: ['staging'] } }) };
  return corral;
};

test('env-switch: one row per useful script, one button per environment with values', async () => {
  const { view } = await plugin.open({ repo: 'app' }, corralFor());
  assert.equal(view.kind, 'table');
  assert.deepEqual(view.rows.map((r) => r.id), ['start', 'web', 'deploy']);
  assert.deepEqual(view.rows[0].actions.map((a) => a.args.env), ['dev', 'staging', 'prod']);
  assert.equal(view.rows[0].actions[2].danger, true);
  assert.match(view.notes[1], /Staging: 2/);
});

test('env-switch: corral.envScripts chooses the scripts', async () => {
  const { view } = await plugin.open({ repo: 'app' }, corralFor({ pkg: { ...pkg, corral: { envScripts: ['web', 'missing'] } } }));
  assert.deepEqual(view.rows.map((r) => r.id), ['web']);
});

test('env-switch: run opens the vault terminal of the environment', async () => {
  const corral = corralFor();
  await plugin.run({ repo: 'app', ids: 'start', env: 'staging' }, corral);
  assert.deepEqual(corral.calls.filter((c) => c.run).map((c) => c.run), ['vault run --env staging --repo app -- npm run start']);
  await assert.rejects(plugin.run({ repo: 'app', ids: 'start; rm', env: 'prod' }, corral), /script/);
  await assert.rejects(plugin.run({ repo: 'app', ids: 'start', env: 'qa' }, corral), /Environment/);
});
