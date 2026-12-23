'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

const ENV_DOC = '| Key | Scope | Environments | Kind |\n|---|---|---|---|\n| `VITE_SUPABASE_URL` | repo | dev, staging, prod | variable |\n| `CLOUDFLARE_API_TOKEN` | shared | staging, prod | **secret** |\n';
const CI = 'deliver:\n  with:\n    token: "${{ secrets.CORRAL_PACKAGES_TOKEN || github.token }}"\n    keep: "${{ vars.CORRAL_KEEP_VERSIONS }}"\n    url: "${{ vars.VITE_TURNSTILE_SITE_KEY }}"\n';

function corralFor(files) {
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }], files: { '/w/site/ENVIRONMENT.md': ENV_DOC, '/w/site/ci/ci.yml': CI, ...files } });
  corral.list = async (dir) => (dir === '.' ? ['flipova', 'site'] : dir === 'flipova' ? ['repos.txt'] : []);
  const declared = [];
  corral.vault = { inventory: async () => [{ scope: 'site', keys: [{ key: 'VITE_SUPABASE_URL', envs: ['prod'], secret: false }] }], declare: async (entries) => { declared.push(...entries); return { added: entries.map((e) => ({ scope: e.scope, key: e.key, envs: e.envs })) }; } };
  corral.declared = declared;
  return corral;
}

test('vault-template: the parsers read ENVIRONMENT.md and ci/ci.yml', () => {
  assert.deepEqual(plugin.parseEnvironmentDoc(ENV_DOC), [{ key: 'VITE_SUPABASE_URL', shared: false, envs: ['dev', 'staging', 'prod'], secret: false }, { key: 'CLOUDFLARE_API_TOKEN', shared: true, envs: ['staging', 'prod'], secret: true }]);
  assert.deepEqual(plugin.parseCi(CI).map((x) => x.key), ['CORRAL_PACKAGES_TOKEN', 'VITE_TURNSTILE_SITE_KEY']);
  assert.match(plugin.sourceOf('EXPO_PUBLIC_SUPABASE_URL').url, /supabase\.com/);
});

test('vault-template: scan writes the template, shared keys apart, with their links', async () => {
  const corral = corralFor({});
  const { view } = await plugin.scan({}, corral);
  const t = JSON.parse(corral.files ? corral.files['flipova/corral.vault-template.json'] : await corral.readFile('flipova/corral.vault-template.json'));
  assert.deepEqual(Object.keys(t.shared).sort(), ['CLOUDFLARE_API_TOKEN', 'CORRAL_PACKAGES_TOKEN']);
  assert.deepEqual(Object.keys(t.repos.site).sort(), ['VITE_SUPABASE_URL', 'VITE_TURNSTILE_SITE_KEY']);
  assert.match(t.shared.CLOUDFLARE_API_TOKEN.url, /dash\.cloudflare\.com/);
  const row = view.rows.find((r) => r.id === 'site|VITE_SUPABASE_URL');
  assert.match(row.cells.state, /not in the vault: dev, staging/);
});

test('vault-template: sync declares the template without values, and a second scan adds nothing', async () => {
  const corral = corralFor({});
  await plugin.scan({}, corral);
  await plugin.sync({}, corral);
  assert.equal(corral.declared.length, 4);
  assert.ok(corral.declared.every((e) => !('value' in e)));
  await plugin.sync({ ids: 'shared|CLOUDFLARE_API_TOKEN' }, corral);
  assert.equal(corral.declared.length, 5);
  const before = await corral.readFile('flipova/corral.vault-template.json');
  await plugin.scan({}, corral);
  assert.equal(await corral.readFile('flipova/corral.vault-template.json'), before);
});

test('vault-template: Fill writes the values typed, an empty one waits as to fill', async () => {
  const corral = corralFor({});
  const filled = [];
  corral.vault.fill = async (entries) => { filled.push(...entries); return { set: entries.filter((e) => e.value), pending: entries.filter((e) => !e.value), kept: [] }; };
  const { view } = await plugin.scan({}, corral);
  const row = view.rows.find((r) => r.id === 'shared|CLOUDFLARE_API_TOKEN');
  assert.deepEqual(row.actions[0].fields.map((f) => [f.id, f.type]), [['staging', 'password'], ['prod', 'password']]);
  await plugin.fill({ ids: row.id, staging: ' tok ', prod: '' }, corral);
  assert.deepEqual(filled.map((e) => [e.env, e.value]), [['staging', 'tok'], ['prod', '']]);
});
