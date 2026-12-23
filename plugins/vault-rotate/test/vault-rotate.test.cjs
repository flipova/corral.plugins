'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

const REF = 'abcdefghijklmnopqrst';
const KEYS = [{ name: 'anon', type: 'legacy', api_key: 'eyJ.anon' }, { name: 'default', type: 'publishable', api_key: 'sb_publishable_NEW' }, { name: 'default', type: 'secret', api_key: 'sb_secret_NEW' }];

function corralFor() {
  const corral = fakeCorral({ fleet: [] });
  const files = {};
  corral.list = async (dir) => (dir === '.' ? ['flipova'] : dir === 'flipova' ? ['repos.txt'] : []);
  corral.readFile = async (f) => { if (!(f in files)) throw new Error('no file'); return files[f]; };
  corral.writeFile = async (f, t) => { files[f] = t; return true; };
  corral.fetchRaw = async (url, init) => {
    assert.match(url, new RegExp(`/v1/projects/${REF}/api-keys\\?reveal=true$`));
    assert.equal(init.headers.authorization, 'Bearer sbp_token');
    return { ok: true, status: 200, text: JSON.stringify(KEYS) };
  };
  corral.vault.inventory = async () => [{ scope: 'shared', keys: [{ key: 'VITE_SUPABASE_PUBLISHABLE_KEY', envs: ['prod'] }, { key: 'VITE_SUPABASE_URL', envs: ['prod'] }, { key: 'OTHER', envs: ['prod'] }] }];
  corral.vault.compare = async (entries) => entries.map((e) => ({ scope: e.scope, key: e.key, env: e.env, state: e.key === 'VITE_SUPABASE_URL' ? 'same' : 'different' }));
  corral.files = files;
  return corral;
}

test('vault-rotate: the fields of a Supabase answer', () => {
  assert.equal(plugin.supabaseField(REF, KEYS, 'publishable'), 'sb_publishable_NEW');
  assert.equal(plugin.supabaseField(REF, KEYS, 'secret:default'), 'sb_secret_NEW');
  assert.equal(plugin.supabaseField(REF, KEYS, 'anon'), 'eyJ.anon');
  assert.equal(plugin.supabaseField(REF, KEYS, 'url'), `https://${REF}.supabase.co`);
  assert.equal(plugin.pick({ data: { keys: [{ v: 1 }] } }, 'data.keys.0.v'), 1);
});

test('vault-rotate: a Supabase source, its suggested mappings, a check and an update', async () => {
  const corral = corralFor();
  const { view } = await plugin.source({ id: 'supabase-prod', provider: 'supabase', target: REF, env: 'prod', token: 'sbp_token' }, corral);
  const table = JSON.parse(corral.files['flipova/corral.vault-rotation.json']);
  assert.deepEqual(table.map.map((m) => `${m.key}<-${m.field}`), ['VITE_SUPABASE_PUBLISHABLE_KEY<-publishable', 'VITE_SUPABASE_URL<-url']);
  assert.ok(!corral.files['flipova/corral.vault-rotation.json'].includes('sbp_token'));
  assert.deepEqual(view.rows.map((r) => r.facets.state), ['different', 'same']);
  assert.ok(!JSON.stringify(view).includes('sb_publishable_NEW'));
  let sent = [];
  corral.vault.update = async (entries) => { sent = entries; return { updated: entries.map((e) => ({ ...e, value: undefined, was: 'different' })), same: [] }; };
  await plugin.update({ ids: '0' }, corral);
  assert.deepEqual(sent, [{ scope: 'shared', key: 'VITE_SUPABASE_PUBLISHABLE_KEY', env: 'prod', value: 'sb_publishable_NEW' }]);
});
