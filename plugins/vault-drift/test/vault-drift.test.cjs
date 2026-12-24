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
  const rows = plugin.drift({ repo: 'site', slug: 'flipova/site', settings: 'https://x', plans, found, inVault: new Set(['VITE_SUPABASE_URL', 'ORG_READ_TOKEN']), now: NOW });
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

test('vault-drift: check reads the forge through Corral and marks a variable whose value differs', async () => {
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }], forge: { keys: { site: [{ level: 'repository', environment: '', key: 'VITE_SUPABASE_URL', kind: 'variable', value: 'https://old', updated: '2026-12-01T00:00:00Z' }] } } });
  corral.vault.targets = async (repo, env) => ({ entries: [{ key: 'VITE_SUPABASE_URL', secret: false, level: 'repository', environment: '' }], missing: [] });
  corral.vault.compare = async (entries) => entries.map((e) => ({ ...e, value: undefined, state: 'different' }));
  corral.vault.inventory = async () => [{ scope: 'site', keys: [{ key: 'VITE_SUPABASE_URL', envs: ['staging', 'prod'] }] }];
  const { view } = await plugin.check({}, corral);
  const row = view.rows.find((r) => r.cells.key === 'VITE_SUPABASE_URL');
  assert.deepEqual(row.facets.state, ['different']);
  assert.equal(row.actions[0].command, 'publish');
  assert.equal(row.actions[0].args.key, 'VITE_SUPABASE_URL', 'that key alone is published');
  assert.equal(row.url, 'https://github.com/flipova/site/settings/secrets/actions');
  assert.deepEqual(view.filters.map((f) => f.id), ['state', 'repo']);
});

test('vault-drift: duplicates and their relevance (a repository copy every environment overrides, an unused environment, the organization kept)', async () => {
  const k = (level, environment, key) => ({ level, environment, key, kind: 'secret', updated: '2026-12-01T00:00:00Z' });
  const keys = [
    k('repository', '', 'CLOUDFLARE_API_TOKEN'), k('environment', 'staging', 'CLOUDFLARE_API_TOKEN'), k('environment', 'production', 'CLOUDFLARE_API_TOKEN'),
    k('environment', 'development', 'DEEPL_API_KEY'),
    k('environment', 'staging', 'ORG_READ_TOKEN'), k('repository', '', 'ORG_READ_TOKEN'), k('organization', '', 'ORG_READ_TOKEN'),
  ];
  const files = {
    '/w/site/.github/workflows/release.yml': "jobs:\n  deliver:\n    environment: ${{ contains(github.ref_name, '-rc') && 'staging' || 'production' }}\n",
  };
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }], files, forge: { keys: { site: keys } } });
  corral.vault.targets = async (repo, env) => ({ entries: [{ key: 'CLOUDFLARE_API_TOKEN', secret: true, level: 'environment', environment: env === 'prod' ? 'production' : 'staging' }, { key: 'ORG_READ_TOKEN', secret: true, level: 'repository', environment: '' }], missing: [] });
  corral.vault.inventory = async () => [{ scope: 'site', keys: [{ key: 'CLOUDFLARE_API_TOKEN', envs: ['staging', 'prod'] }, { key: 'ORG_READ_TOKEN', envs: ['staging', 'prod'] }, { key: 'DEEPL_API_KEY', envs: ['dev'] }] }];
  assert.deepEqual(await plugin.environmentsOf(corral, '/w/site'), ['staging', 'production']);
  const { view } = await plugin.check({}, corral);
  const row = (key, level) => view.rows.find((r) => r.cells.key === key && r.cells.level === level);
  assert.match(row('CLOUDFLARE_API_TOKEN', 'repository').cells.state, /^duplicate \(the environments staging, production override it/);
  assert.ok(row('CLOUDFLARE_API_TOKEN', 'repository').actions.some((a) => a.command === 'remove'));
  assert.match(row('DEEPL_API_KEY', 'environment development').cells.state, /unused environment \(no pipeline .* development\)/);
  assert.match(row('ORG_READ_TOKEN', 'environment staging').cells.state, /overrides the repository value in staging/);
  const org = row('ORG_READ_TOKEN', 'organization');
  assert.match(org.cells.state, /overridden by the repository copy/);
  assert.equal(org.actions.length, 0, 'the organization level is never deleted from here');
  assert.match(view.actions.find((a) => a.command === 'cleanup').label, /Delete the 3 that nothing reads/);
  await plugin.cleanup({}, corral);
  const removed = corral.calls.find((c) => c.remove).remove;
  assert.deepEqual(removed.map((e) => `${e.level}:${e.environment}:${e.key}`).sort(), ['environment:development:DEEPL_API_KEY', 'environment:staging:ORG_READ_TOKEN', 'repository::CLOUDFLARE_API_TOKEN']);
});

test('vault-drift: the vault state of each key, filled, empty or absent', () => {
  const inv = [{ scope: 'site', keys: [{ key: 'A', envs: ['prod'], pending: ['staging'] }] }, { scope: 'shared', keys: [{ key: 'B', envs: ['staging'] }] }];
  assert.deepEqual(plugin.vaultState(inv, 'site', 'A', 'prod'), { state: 'filled', scope: 'site' });
  assert.deepEqual(plugin.vaultState(inv, 'site', 'A', 'staging'), { state: 'empty', scope: 'site' });
  assert.deepEqual(plugin.vaultState(inv, 'site', 'B', 'staging'), { state: 'filled', scope: 'shared' });
  assert.deepEqual(plugin.vaultState(inv, 'site', 'C', 'prod'), { state: 'absent', scope: 'site' });
});

test('vault-drift: the extras are deleted through Corral in one confirmation, never the organization', async () => {
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }], forge: { kind: 'gitlab', label: 'GitLab', keys: { site: [{ level: 'repository', environment: '', key: 'OLD_KEY', kind: 'secret', updated: '2026-01-01T00:00:00Z' }, { level: 'organization', environment: '', key: 'ORG_ONLY', kind: 'secret' }] } } });
  corral.vault.targets = async () => ({ entries: [], missing: [] });
  const { view } = await plugin.check({}, corral);
  assert.ok(view.rows.find((r) => r.cells.key === 'OLD_KEY').actions.some((a) => a.command === 'remove'));
  assert.ok(!view.rows.some((r) => r.cells.key === 'ORG_ONLY'), 'the organization keys are not listed as extra');
  assert.match(view.actions.find((a) => a.command === 'cleanup').label, /Delete the 1 that nothing reads/);
  await plugin.cleanup({}, corral);
  assert.deepEqual(corral.calls.filter((c) => c.remove).map((c) => c.remove.map((e) => e.key)), [['OLD_KEY']]);
});

test('vault-drift: a key empty in the vault is filled from the table, then the check again', async () => {
  const corral = fakeCorral({ fleet: [] });
  let written;
  corral.vault.fill = async (e) => { written = e; return { set: e, pending: [], kept: [] }; };
  const r = await plugin.fill({ repo: 'site', scope: 'site', key: 'K', env: 'prod', value: ' v ', secret: '1' }, corral);
  assert.deepEqual(written, [{ scope: 'site', key: 'K', env: 'prod', value: 'v', secret: true }]);
  assert.equal(r.view.title, 'Vault and forge');
  await plugin.publish({ repo: 'site', env: 'prod', key: 'K' }, corral);
  assert.ok(corral.calls.some((c) => c.run === 'vault publish --repo site --env prod --only K'));
});

test('vault-drift: a key only the forge holds is copied into the vault (a variable with its value, a secret typed)', async () => {
  const keys = [{ level: 'environment', environment: 'production', key: 'APP_URL', kind: 'variable', value: 'https://app.flipova.fr' }, { level: 'repository', environment: '', key: 'API_TOKEN', kind: 'secret' }];
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }], forge: { keys: { site: keys } } });
  corral.vault.targets = async () => ({ entries: [], missing: [{ key: 'APP_URL', kind: 'variable' }, { key: 'API_TOKEN', kind: 'secret' }] });
  const written = [];
  corral.vault.fill = async (e) => { written.push(...e); return { set: e, pending: [], kept: [] }; };
  const { view } = await plugin.check({}, corral);
  const copy = (key) => view.rows.find((r) => r.cells.key === key && r.cells.env === 'staging').actions.find((a) => a.command === 'import');
  assert.ok(!copy('APP_URL').fields, 'a variable needs nothing typed');
  assert.equal(copy('API_TOKEN').fields[0].type, 'password');
  await plugin.import(copy('APP_URL').args, corral);
  await plugin.import({ ...copy('API_TOKEN').args, value: ' s3cr3t ' }, corral);
  assert.deepEqual(written, [{ scope: 'site', key: 'APP_URL', env: 'staging', value: 'https://app.flipova.fr', secret: false }, { scope: 'site', key: 'API_TOKEN', env: 'staging', value: 's3cr3t', secret: true }]);
});
