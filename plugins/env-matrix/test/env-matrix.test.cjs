'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

const DOC = '| Key | Scope | Environments | Kind |\n|---|---|---|---|\n| `VITE_SUPABASE_URL` | repo | dev, staging, prod | variable |\n| `CLOUDFLARE_API_TOKEN` | shared | staging, prod | **secret** |\n';

test('env-matrix: a cell per environment, red where staging or prod would miss the key', async () => {
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }], files: { '/w/site/ENVIRONMENT.md': DOC } });
  corral.vault.targets = async (repo, env) => ({
    entries: env === 'prod' ? [{ key: 'VITE_SUPABASE_URL' }, { key: 'CLOUDFLARE_API_TOKEN' }] : env === 'staging' ? [{ key: 'VITE_SUPABASE_URL' }] : [],
    missing: env === 'staging' ? [{ key: 'CORRAL_VSCODE_REGISTRIES', kind: 'variable' }] : [],
  });
  corral.vault.inventory = async () => [{ scope: 'site', keys: [{ key: 'VITE_SUPABASE_URL', envs: ['staging', 'prod'], pending: ['dev'] }] }];
  const { view } = await plugin.open({}, corral);
  const row = (k) => view.rows.find((r) => r.cells.key === k);
  assert.deepEqual([row('VITE_SUPABASE_URL').cells.dev, row('VITE_SUPABASE_URL').tone], [{ text: 'to fill', tone: 'warn' }, 'warn']);
  assert.deepEqual(row('CLOUDFLARE_API_TOKEN').cells.staging, { text: 'missing', tone: 'bad' });
  assert.deepEqual(row('CLOUDFLARE_API_TOKEN').cells.dev, { text: '' });
  assert.deepEqual(row('CLOUDFLARE_API_TOKEN').facets.state, ['breaks-staging']);
  assert.equal(row('CORRAL_VSCODE_REGISTRIES').tone, 'bad');
  // declare: the missing environments only
  const declared = [];
  corral.vault.declare = async (entries) => { declared.push(...entries); return { added: entries }; };
  await plugin.declare({ ids: 'site|CLOUDFLARE_API_TOKEN,site|VITE_SUPABASE_URL' }, corral);
  assert.deepEqual(declared, [{ scope: 'site', key: 'CLOUDFLARE_API_TOKEN', envs: ['staging'], secret: true }]);
});
