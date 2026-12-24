'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

const NOW = Date.parse('2026-12-23T12:00:00Z');
const plans = {
  staging: { entries: [{ key: 'VITE_SUPABASE_URL', secret: false, level: 'environment', environment: 'staging' }, { key: 'ORG_READ_TOKEN', secret: true, level: 'repository', environment: '', dependabot: true }], missing: [{ key: 'CORRAL_VSCODE_REGISTRIES', kind: 'variable' }] },
  prod: { entries: [{ key: 'VITE_SUPABASE_URL', secret: false, level: 'environment', environment: 'production' }, { key: 'ORG_READ_TOKEN', secret: true, level: 'repository', environment: '' }], missing: [] },
};

test('vault-drift: missing, elsewhere, not in the vault, extra and stale', () => {
  const found = {
    'environment:staging:VITE_SUPABASE_URL': { level: 'environment', environment: 'staging', key: 'VITE_SUPABASE_URL', kind: 'variable', updated: '2026-12-01T00:00:00Z', value: 'https://x' },
    'repository::VITE_SUPABASE_URL': { level: 'repository', environment: '', key: 'VITE_SUPABASE_URL', kind: 'variable', updated: '2026-12-01T00:00:00Z' },
    'repository::ORG_READ_TOKEN': { level: 'repository', environment: '', key: 'ORG_READ_TOKEN', kind: 'secret', updated: '2025-01-01T00:00:00Z' },
    'repository::OLD_KEY': { level: 'repository', environment: '', key: 'OLD_KEY', kind: 'secret', updated: '2026-01-01T00:00:00Z' },
  };
  const rows = plugin.drift({ repo: 'site', slug: 'flipova/site', plans, found, inVault: new Set(['VITE_SUPABASE_URL', 'ORG_READ_TOKEN']), now: NOW });
  const st = (key, level) => rows.find((r) => r.key === key && (!level || r.level === level))?.state;
  assert.equal(st('VITE_SUPABASE_URL', 'environment staging'), 'published');
  assert.equal(st('VITE_SUPABASE_URL', 'environment production'), 'elsewhere');
  assert.equal(st('ORG_READ_TOKEN', 'repository'), 'published');
  assert.ok(rows.find((r) => r.key === 'ORG_READ_TOKEN' && r.level === 'repository').stale);
  assert.equal(st('ORG_READ_TOKEN', 'dependabot'), 'missing');
  assert.equal(st('CORRAL_VSCODE_REGISTRIES'), 'novault');
  assert.equal(st('OLD_KEY'), 'extra');
  assert.ok(rows.find((r) => r.key === 'VITE_SUPABASE_URL' && r.compare).compare.value === 'https://x');
});

test('vault-drift: check reads GitHub through gh and marks a variable whose value differs', async () => {
  const gh = {
    'actions/variables': '{"name":"VITE_SUPABASE_URL","value":"https://old","updated_at":"2026-12-01T00:00:00Z"}',
    environments: '',
  };
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }] });
  corral.exec = async (program, args) => {
    if (program === 'git') return { code: 0, stdout: 'https://github.com/flipova/site.git\n', stderr: '' };
    const path = args[2];
    const hit = Object.keys(gh).find((k) => path.includes(`/${k}?`));
    return { code: 0, stdout: hit ? gh[hit] : '', stderr: '' };
  };
  corral.vault.targets = async (repo, env) => ({ entries: [{ key: 'VITE_SUPABASE_URL', secret: false, level: 'repository', environment: '' }], missing: [] });
  corral.vault.compare = async (entries) => entries.map((e) => ({ ...e, value: undefined, state: 'different' }));
  corral.vault.inventory = async () => [{ scope: 'site', keys: [{ key: 'VITE_SUPABASE_URL', envs: ['staging', 'prod'] }] }];
  const { view } = await plugin.check({}, corral);
  const row = view.rows.find((r) => r.cells.key === 'VITE_SUPABASE_URL');
  assert.deepEqual(row.facets.state, ['different']);
  assert.equal(row.actions[0].command, 'publish');
  assert.equal(row.actions[0].args.key, 'VITE_SUPABASE_URL', 'that key alone is published');
  assert.deepEqual(view.filters.map((f) => f.id), ['state', 'repo']);
});

test('vault-drift: the vault state of each key, filled, empty or absent', () => {
  const inv = [{ scope: 'site', keys: [{ key: 'A', envs: ['prod'], pending: ['staging'] }] }, { scope: 'shared', keys: [{ key: 'B', envs: ['staging'] }] }];
  assert.deepEqual(plugin.vaultState(inv, 'site', 'A', 'prod'), { state: 'filled', scope: 'site' });
  assert.deepEqual(plugin.vaultState(inv, 'site', 'A', 'staging'), { state: 'empty', scope: 'site' });
  assert.deepEqual(plugin.vaultState(inv, 'site', 'B', 'staging'), { state: 'filled', scope: 'shared' });
  assert.deepEqual(plugin.vaultState(inv, 'site', 'C', 'prod'), { state: 'absent', scope: 'site' });
});

test('vault-drift: the cleaning deletes from GitHub at the right level, never the organization', async () => {
  assert.equal(plugin.pathOf('flipova/site', { level: 'environment', environment: 'production', kind: 'variable' }, 'K'), 'repos/flipova/site/environments/production/variables/K');
  assert.equal(plugin.pathOf('flipova/site', { level: 'dependabot', kind: 'secret' }, 'K'), 'repos/flipova/site/dependabot/secrets/K');
  assert.equal(plugin.pathOf('flipova/site', { level: 'organization', kind: 'secret' }, 'K'), null);
  const gh = {
    'actions/secrets': '{"name":"OLD_KEY","updated_at":"2026-01-01T00:00:00Z"}',
    'organization-secrets': '{"name":"ORG_ONLY","updated_at":"2026-01-01T00:00:00Z"}',
  };
  const deleted = [];
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }] });
  corral.exec = async (program, args) => {
    if (program === 'git') return { code: 0, stdout: 'https://github.com/flipova/site.git\n', stderr: '' };
    if (args[1] === '-X') { deleted.push(args[3]); return { code: 0, stdout: '', stderr: '' }; }
    const hit = Object.keys(gh).find((k) => args[2].includes(`/${k}?`));
    return { code: 0, stdout: hit ? gh[hit] : '', stderr: '' };
  };
  corral.vault.targets = async () => ({ entries: [], missing: [] });
  const { view } = await plugin.check({}, corral);
  const extra = view.rows.find((r) => r.cells.key === 'OLD_KEY');
  assert.ok(extra.actions.some((a) => a.command === 'remove' && /Nothing in the vault nor in the workflows needs it/.test(a.confirm)));
  assert.ok(!view.rows.some((r) => r.cells.key === 'ORG_ONLY'), 'the organization keys are not listed as extra');
  const clean = view.actions.find((a) => a.command === 'cleanup');
  assert.match(clean.label, /Delete the 1 extra on GitHub/);
  await plugin.cleanup({}, corral);
  assert.deepEqual(deleted, ['repos/flipova/site/actions/secrets/OLD_KEY']);
});

test('vault-drift: a key empty in the vault is filled from the table, then the check again', async () => {
  const corral = fakeCorral({ fleet: [] });
  let written;
  corral.vault.fill = async (e) => { written = e; return { set: e, pending: [], kept: [] }; };
  const r = await plugin.fill({ repo: 'site', scope: 'site', key: 'K', env: 'prod', value: ' v ', secret: '1' }, corral);
  assert.deepEqual(written, [{ scope: 'site', key: 'K', env: 'prod', value: 'v', secret: true }]);
  assert.equal(r.view.title, 'Vault and GitHub');
  await plugin.publish({ repo: 'site', env: 'prod', key: 'K' }, corral);
  assert.ok(corral.calls.some((c) => c.run === 'vault publish --repo site --env prod --only K'));
});
