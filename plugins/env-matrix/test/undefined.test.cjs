'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

test('env-matrix: a key left undefined on purpose breaks nothing and is not declared again', async () => {
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }], files: { '/w/site/ENVIRONMENT.md': '| `API_URL` | repo | staging, prod | variable |\n' } });
  corral.vault.targets = async (repo, env) => ({ entries: env === 'prod' ? [{ key: 'API_URL' }] : [], missing: [] });
  corral.vault.inventory = async () => [{ scope: 'site', keys: [{ key: 'API_URL', envs: ['prod'], none: ['staging'] }] }];
  const { view } = await plugin.open({}, corral), row = view.rows[0];
  assert.deepEqual([row.cells.staging, row.tone, row.facets.state, row.actions.length], [{ text: 'undefined', tone: '' }, 'ok', ['ok'], 0]);
  const declared = []; corral.vault.declare = async (e) => { declared.push(...e); return { added: e }; };
  await plugin.declare({ ids: 'site|API_URL' }, corral); assert.equal(declared.length, 0);
});
