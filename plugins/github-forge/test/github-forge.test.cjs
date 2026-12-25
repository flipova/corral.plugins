'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const plugin = require('../index.cjs');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const json = x => ({ stdout: JSON.stringify(x) });
function mock() {
  const c = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true }], exec: {
    'git remote get-url origin': { stdout: 'https://github.com/flipova/site.git' },
    'gh secret list --repo flipova/site --json': json([{ name: 'TOKEN' }, { name: 'OTHER' }]),
    'gh variable list --repo flipova/site --json': json([{ name: 'EXTRA' }]),
    'gh api repos/flipova/site/environments': json(['production']),
    'gh secret list --repo flipova/site --env production': json([{ name: 'TOKEN' }]),
    'gh api repos/flipova/site/actions/organization-secrets': json([{ name: 'ORG' }]),
  } });
  c.vault.keys = async () => ({ TOKEN: { secret: true, envs: ['prod'] }, MISSING: { secret: false, envs: ['prod'] } });
  c.vault.targets = async (_repo, env) => ({ entries: env === 'prod' ? [{ key: 'TOKEN', secret: true, level: 'environment', environment: 'production' }, { key: 'MISSING', secret: false, level: 'repository' }] : [], missing: [] });
  c.vault.plan = async () => ({ entries: [{ key: 'TOKEN', secret: true, value: 'fake-token', level: 'environment', environment: 'production' }, { key: 'MISSING', secret: false, value: 'value', level: 'repository' }], missing: [] });
  delete c.forge; // Exercise the compatibility path; the modern host is tested below.
  return c;
}
const deleted = c => c.calls.filter(x => /gh (secret|variable) delete /.test(x.line || '')).map(x => x.line);
test('GitHub inventory exposes actual filters, duplicates, vault-only rows, and selection', async () => {
  const c = mock(); const { view } = await plugin.remote({ repo: 'site' }, c);
  assert.equal(view.select, true); assert.equal(view.selectionScope, 'visible');
  assert.deepEqual(view.filters.map(f => f.id), ['state','kind','level','environment']);
  const duplicate = view.rows.find(r => r.facets.state.includes('duplicate'));
  assert.equal(duplicate.cells.name, 'TOKEN'); assert.equal(duplicate.cells.level, 'repository');
  assert.ok(view.rows.some(r => r.cells.name === 'MISSING' && r.facets.state.includes('missing')));
  const clean = await plugin.clean({ repo: 'site' }, c); assert.deepEqual(clean.view.filter, { state: 'extra' });
  assert.deepEqual(deleted(c), []);
});
test('GitHub selected delete protects organization and leaves unselected copies', async () => {
  const c = mock(); const { view } = await plugin.remote({ repo: 'site' }, c);
  const ids = view.rows.filter(r => r.facets.state.includes('duplicate') || r.cells.level === 'organization').map(r=>r.id).join(',');
  await plugin['delete-selected']({ repo: 'site', ids }, c);
  assert.deepEqual(deleted(c), ['gh secret delete TOKEN --repo flipova/site']);
  assert.ok(c.lines.some(x=>x.text.includes('ineligible')));
});
test('GitHub refuses deletion of all copies, empty input, and stale IDs', async () => {
  const c = mock(); const { view } = await plugin.remote({ repo: 'site' }, c);
  await assert.rejects(plugin['delete-selected']({ repo: 'site' }, c), /Select/);
  await assert.rejects(plugin['delete-selected']({ repo: 'site', ids: 'unknown' }, c), /expired/);
  await plugin['delete-selected']({ repo: 'site', ids: view.rows.filter(r => r.cells.name === 'TOKEN').map(r=>r.id).join(',') }, c);
  assert.deepEqual(deleted(c), []);
});
test('GitHub publication applies only selected vault keys at planned levels', async () => {
  const c = mock(); const { view } = await plugin.remote({ repo: 'site' }, c);
  const id = view.rows.find(r => r.cells.name === 'TOKEN').id;
  await plugin['publish-selected']({ repo: 'site', ids: id, env: 'prod' }, c);
  const writes = c.calls.filter(x => /gh (secret|variable) set /.test(x.line || ''));
  assert.equal(writes.length, 1); assert.equal(writes[0].line, 'gh secret set TOKEN --repo flipova/site --env production');
  assert.equal(writes[0].options.input, 'fake-token');
  assert.ok(!JSON.stringify(await c.storage.get('remote-selection')).includes('fake-token'));
});
test('GitHub deletion refused by user does not write', async () => {
  const c = mock(); const { view } = await plugin.remote({ repo: 'site' }, c);
  c.confirm = async () => false;
  await plugin['delete-selected']({ repo: 'site', ids: view.rows.find(r => r.cells.name === 'EXTRA').id }, c);
  assert.deepEqual(deleted(c), []);
});

test('modern host incomplete inventories refuse actions; planned publication uses guarded forge client', async () => {
  const c = mock();
  c.forge = { keys: async () => ({ keys: [], problems: ['GitHub API rate limit reached'] }) };
  await assert.rejects(plugin.remote({repo:'site'},c), /Incomplete GitHub scan/);
  const targetCalls = [];
  c.forge = { keys: async () => ({ keys:[{key:'TOKEN',kind:'secret',level:'environment',environment:'production'}], problems:[] }), publish: async (repo,env,keys) => {targetCalls.push({repo,env,keys});return {sent:keys,failed:[]};} };
  c.vault.plan = async () => ({entries:[{key:'TOKEN',secret:true,referenced:true,level:'environment',environment:'production'},{key:'UNUSED',secret:true,referenced:false,level:'repository'}],missing:[]});
  await plugin.publish({repo:'site',env:'prod',exact:true},c);
  assert.deepEqual(targetCalls,[{repo:'site',env:'prod',keys:['TOKEN']}]);
  assert.ok(!c.calls.some(x=>/gh (secret|variable) set/.test(x.line||'')));
});
