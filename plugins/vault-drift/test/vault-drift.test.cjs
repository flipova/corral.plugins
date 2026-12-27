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

test('vault-drift: the copy of one environment is never offered to the other', async () => {
  const entry = { key: 'CORRAL_VSCODE_REGISTRIES', secret: false, level: 'environment', environment: 'production' };
  const prod = { level: 'environment', environment: 'production', key: entry.key, kind: 'variable', updated: '2026-12-23T00:00:00Z', value: 'marketplace' };
  const missing = [{ key: entry.key, kind: 'variable' }];
  const run = (plans, found, used) => plugin.drift({ repo: 'corral', slug: 'flipova/corral', plans, found: Object.fromEntries(found.map((f, i) => [i, f])), inVault: new Set(), used, now: NOW }).map(r => [r.env, r.level, r.state, r.detail || '']);
  // in the vault for prod, on the forge in production, no pipeline in staging: one line, published
  assert.deepEqual(run({ staging: { entries: [], missing }, prod: { entries: [entry], missing: [] } }, [prod], ['production', 'github-pages']), [['prod', 'environment production', 'published', '']]);
  // pipelines in both: staging has nothing, and the copy of production is not its own
  assert.deepEqual(run({ staging: { entries: [], missing }, prod: { entries: [entry], missing: [] } }, [prod], ['staging', 'production']), [['staging', '', 'novault', 'nowhere'], ['prod', 'environment production', 'published', '']]);
  // in no vault: the copy of production goes to prod
  assert.deepEqual(run({ staging: { entries: [], missing }, prod: { entries: [], missing } }, [prod], ['production']), [['prod', 'environment production', 'novault', 'on the forge only']]);
  assert.deepEqual(run({ staging: { entries: [], missing }, prod: { entries: [], missing } }, [prod], null).at(-1), ['prod', 'environment production', 'novault', 'on the forge only']);
  await assert.rejects(plugin.import({ repo: 'corral', key: entry.key, env: 'staging', level: 'environment', environment: 'production' }, fakeCorral({ fleet: [] })), /does not go into staging/);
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
  assert.deepEqual(view.filters.map((f) => f.id), ['state', 'kind', 'level', 'env']);
  assert.equal(view.select, true);
  assert.equal(view.selectionScope, 'visible');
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
  assert.equal(view.actions.find((a) => a.command === 'cleanup').selection, true);
  await plugin.cleanup({ ids: view.rows.filter(r => ['duplicate', 'unused'].some(s => r.facets.state.includes(s))).map(r => r.id).join(',') }, corral);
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
  assert.equal(view.actions.find((a) => a.command === 'cleanup').selection, true);
  await plugin.cleanup({ ids: view.rows.find(r => r.cells.key === 'OLD_KEY').id }, corral);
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
  const copy = (key) => view.rows.find((r) => r.cells.key === key && r.cells.env === (key === 'APP_URL' ? 'prod' : 'staging')).actions.find((a) => a.command === 'import');
  assert.ok(!copy('APP_URL').fields, 'a variable needs nothing typed');
  assert.equal(copy('API_TOKEN').fields[0].type, 'password');
  await plugin.import(copy('APP_URL').args, corral);
  await plugin.import({ ...copy('API_TOKEN').args, value: ' s3cr3t ' }, corral);
  assert.deepEqual(written, [{ scope: 'site', key: 'APP_URL', env: 'prod', value: 'https://app.flipova.fr', secret: false }, { scope: 'site', key: 'API_TOKEN', env: 'staging', value: 's3cr3t', secret: true }]);
});

test('filter-selected cleanup deletes only selected safe candidates, rejects empty and stale selection', async () => {
  const keys = [
    { level: 'repository', key: 'OLD_A', kind: 'secret' },
    { level: 'repository', key: 'OLD_B', kind: 'variable' },
    { level: 'organization', key: 'ORG', kind: 'secret' },
  ];
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true }], forge: { keys: { site: keys } } });
  const { view } = await plugin.check({}, corral);
  await assert.rejects(plugin.cleanup({}, corral), /Select/);
  await assert.rejects(plugin.cleanup({ ids: 'not-a-row' }, corral), /out of date/);
  assert.equal(corral.calls.filter(x => x.remove).length, 0);
  const a = view.rows.find(r => r.cells.key === 'OLD_A');
  await plugin.cleanup({ ids: a.id + ',' + a.id }, corral);
  assert.deepEqual(corral.calls.find(x => x.remove).remove.map(x => x.key), ['OLD_A']);
});

test('bulk publish groups selected keys by repo and env, excludes other rows', async () => {
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true }] });
  corral.vault.targets = async (_repo, env) => ({
    entries: ['A','B','C'].map(key => ({ key, secret: true, level: 'environment', environment: env === 'prod' ? 'production' : 'staging' })), missing: [],
  });
  corral.vault.inventory = async () => [{ scope: 'site', keys: ['A','B','C'].map(key => ({ key, envs: ['staging','prod'] })) }];
  const { view } = await plugin.check({}, corral);
  const ids = view.rows.filter(r => r.cells.env === 'prod' && ['A','B'].includes(r.cells.key)).map(r => r.id).join(',');
  await plugin['publish-selected']({ ids }, corral);
  assert.deepEqual(corral.calls.filter(x => x.publish).map(x => x.publish), [{ repo: 'site', env: 'prod', keys: ['A','B'] }]);
});

test('bulk fill copies variables and declares secrets, no unselected rows', async () => {
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true }], forge: { keys: { site: [
    { level: 'repository', key: 'VAR', kind: 'variable', value: 'public value' }, { level: 'repository', key: 'SEC', kind: 'secret' },
  ] } } });
  corral.vault.targets = async () => ({ entries: [], missing: [{ key: 'VAR', kind: 'variable' }, { key: 'SEC', kind: 'secret' }, { key: 'OTHER', kind: 'secret' }] });
  let entries; corral.vault.fill = async e => { entries = e; return { set: [], pending: [], kept: [] }; };
  const { view } = await plugin.check({}, corral);
  await plugin['fill-selected']({ ids: view.rows.filter(r => ['VAR','SEC'].includes(r.cells.key)).map(r => r.id).join(',') }, corral);
  assert.deepEqual(entries.map(e=>[e.key,e.secret,e.value]), [['VAR',false,'public value'],['SEC',true,'']]);
  assert.ok(!(JSON.stringify(await corral.storage.get('selection')).includes('public value')));
});

test('incomplete scan or a changed duplicate is never deleted by bulk cleanup', async () => {
  const keys = [{ level: 'repository', key: 'OLD', kind: 'secret' }];
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true }], forge: { keys: { site: keys } } });
  const { view } = await plugin.check({}, corral);
  const id = view.rows.find(r => r.cells.key === 'OLD').id;
  corral.vault.targets = async () => { throw Error('unavailable'); };
  await plugin.cleanup({ ids: id }, corral);
  assert.equal(corral.calls.filter(x => x.remove).length, 0); assert.match(corral.lines.at(-1).text, /not read completely/);
});

test('vault-drift: on Gitea and Forgejo the environments are read in the names of the keys (NPM_TOKEN__STAGING)', async () => {
  const files = {
    '/w/a/.forgejo/workflows/release.yml': "jobs:\n  deliver:\n    env:\n      T: ${{ (secrets[format('NPM_TOKEN__{0}', contains(github.ref_name, '-rc') && 'STAGING' || 'PRODUCTION')] || secrets.NPM_TOKEN) }}\n",
    '/w/b/.gitea/workflows/release.yml': 'jobs:\n  deliver:\n    env:\n      T: ${{ (secrets.NPM_TOKEN__PRODUCTION || secrets.NPM_TOKEN) }}\n',
  };
  const corral = fakeCorral({ fleet: [], files });
  assert.deepEqual(await plugin.environmentsOf(corral, '/w/a'), ['staging', 'production']);
  assert.deepEqual(await plugin.environmentsOf(corral, '/w/b'), ['production']);
});

test('vault-drift: every key of the forge has a line (known to the vault but read by no pipeline, set on the forge itself)', async () => {
  const k = (level, environment, key, kind = 'secret') => ({ level, environment, key, kind, updated: '2026-12-01T00:00:00Z' });
  const keys = [
    k('repository', '', 'CORRAL_RUNS_ON', 'variable'), k('repository', '', 'NODE_VERSION', 'variable'), k('repository', '', 'SMTP_PASS'), k('repository', '', 'ONLY_HERE'), k('repository', '', 'CODE_ONLY', 'variable'),
    k('environment', 'production', 'STRIPE_SECRET_KEY'), k('environment', 'staging', 'STRIPE_SECRET_KEY'), k('environment', 'production', 'STRIPE_API_KEY'),
  ];
  const wf = "jobs:\n  a:\n    runs-on: ${{ fromJSON(vars.CORRAL_RUNS_ON || '\"ubuntu-latest\"') }}\n    # secrets.SMTP_PASS is not read here\n    environment: ${{ contains(github.ref_name, '-rc') && 'staging' || 'production' }}\n    env:\n      K: ${{ secrets.STRIPE_API_KEY }}\n";
  const check = async (text) => {
    const corral = fakeCorral({ fleet: [{ name: 'api', dir: '/w/api', cloned: true, enabled: true }], files: { '/w/api/.github/workflows/release.yml': text, '/w/api/ENVIRONMENT.md': '| `CODE_ONLY` | read by the functions |' }, forge: { keys: { api: keys } } });
    corral.vault.targets = async (repo, env) => ({ entries: ['STRIPE_API_KEY', 'STRIPE_SECRET_KEY', 'SMTP_PASS'].map((key) => ({ key, secret: true, level: 'environment', environment: env === 'prod' ? 'production' : 'staging', referenced: key === 'STRIPE_API_KEY' })), missing: [] });
    corral.vault.inventory = async () => [{ scope: 'api', keys: [{ key: 'STRIPE_API_KEY', envs: ['prod'] }, { key: 'STRIPE_SECRET_KEY', envs: ['prod'], pending: ['staging'] }, { key: 'SMTP_PASS', envs: ['prod'] }] }];
    const { view } = await plugin.check({}, corral);
    return { view, records: (await corral.storage.get('selection')).rows, row: (key, level) => view.rows.find((r) => r.cells.key === key && (!level || r.cells.level === level)) };
  };
  const a = await check(wf);
  for (const x of keys) assert.ok(a.row(x.key, x.level === 'environment' ? `environment ${x.environment}` : x.level), `${x.key} (${x.level} ${x.environment}) has a line`);
  assert.equal(a.row('CORRAL_RUNS_ON').facets.state[0], 'pipeline');
  assert.ok(!a.row('CORRAL_RUNS_ON').actions.some((x) => x.command === 'remove'), 'a variable the pipeline reads is not offered for deletion');
  assert.equal(a.row('NODE_VERSION').facets.state[0], 'extra');
  assert.equal(a.row('SMTP_PASS').facets.state[0], 'unread', 'a name in a comment is not read');
  const removable = a.records.filter((r) => r.removable).map((r) => `${r.key}/${r.at.environment}`).sort();
  assert.deepEqual(removable, ['NODE_VERSION/', 'ONLY_HERE/'], 'a key of the vault or of the project may serve the code: never a candidate');
  assert.equal(a.row('CODE_ONLY').facets.state[0], 'unread'); assert.match(a.row('CODE_ONLY').cells.state, /named in ENVIRONMENT\.md/);
  assert.equal(a.row('SMTP_PASS').tone, 'info'); assert.match(a.row('SMTP_PASS').actions.find((x) => x.command === 'remove').confirm, /may rely on it/);
  assert.match(a.row('STRIPE_SECRET_KEY', 'environment staging').cells.state, /only copy/);
  const b = await check(wf + '  b:\n    uses: ./x.yml\n    secrets: inherit\n');
  assert.ok(!b.records.some((r) => r.state === 'unread' && r.removable), 'keys passed without a name: nothing is said to be unread for sure');
});

test('vault-drift: the code is searched on request only, in the repository of the key only; the cleaning searches again before it deletes', async () => {
  const k = (key) => ({ level: 'repository', environment: '', key, kind: 'secret', updated: '2026-12-01T00:00:00Z' });
  const make = ({ computed = {}, failed = [] } = {}) => {
    const corral = fakeCorral({ fleet: ['api', 'ai'].map((name) => ({ name, dir: `/w/${name}`, cloned: true, enabled: true })), files: { '/w/api/.github/workflows/r.yml': 'jobs:\n  a:\n    steps: []\n' }, forge: { keys: { api: ['USED', 'SIBLING', 'NOWHERE', 'NO_VALUE', 'CODE_ONLY', 'EXTRA'].map(k), ai: [k('OTHER')] } } });
    corral.vault.inventory = async () => [{ scope: 'api', keys: ['USED', 'SIBLING', 'NOWHERE'].map((key) => ({ key, envs: ['prod'] })).concat({ key: 'NO_VALUE', envs: [], pending: ['prod'] }) }];
    const asked = [], usage = { USED: [{ repo: 'api', file: 'f/index.ts', line: 13, how: 'read' }], SIBLING: [{ repo: 'ai', file: 'src/w.ts', line: 2, how: 'read' }], CODE_ONLY: [{ repo: 'api', file: 'x.py', line: 1, how: 'read' }] };
    corral.code = { usage: async (keys, { repos }) => { asked.push(repos); return { usage, computed, searched: Object.keys(repos).filter((r) => !failed.includes(r)), failed: failed.map((repo) => ({ repo, why: 'no' })) }; } };
    return { corral, asked, usage };
  };
  const row = (r, key) => r.view.rows.find((x) => x.cells.key === key), ids = async (corral, ...keys) => (await corral.storage.get('selection')).rows.filter((x) => keys.includes(x.key)).map((x) => x.id).join(',');
  const { corral, asked, usage } = make();
  let forge = 0; const read = corral.forge.keys; corral.forge.keys = async (r) => { forge++; return read(r); };

  let r = await plugin.check({ repo: 'api' }, corral);
  assert.equal(asked.length, 0, 'nothing is searched when the screen opens'); assert.ok(!r.view.columns.some((c) => c.id === 'code'));
  assert.ok(!(await corral.storage.get('selection')).rows.find((x) => x.key === 'NOWHERE').removable, 'never said to be useless without a search');
  const before = forge;
  r = await plugin.scan({ repo: 'api', key: 'USED' }, corral);
  assert.deepEqual(asked.pop(), { api: ['USED'] }); assert.match(row(r, 'USED').cells.code.text, /^f\/index\.ts:13 \(read by the code\)/); assert.equal(row(r, 'SIBLING').cells.code.text, 'not searched');
  r = await plugin.scan({ ids: await ids(corral, 'SIBLING') }, corral);
  assert.deepEqual(asked.pop(), { api: ['SIBLING'] }, 'in its own repository'); assert.equal(row(r, 'SIBLING').cells.code.text, 'not found', 'the code of another repository does not count');
  r = await plugin.scan({}, corral); assert.equal(asked.pop().api.length, 6); assert.equal(forge, before, 'the forge is not read again');
  assert.equal(row(r, 'CODE_ONLY').facets.state[0], 'unread', 'not in the vault, but read by the code: not an extra');
  assert.deepEqual((await corral.storage.get('selection')).rows.filter((x) => x.removable && x.repo === 'api').map((x) => x.key).sort(), ['EXTRA', 'NOWHERE', 'SIBLING']);
  assert.match(row(await plugin.check({}, corral), 'USED').cells.code.text, /index\.ts/, 'what was searched is kept'); assert.equal(asked.length, 0);

  // used since: the search made just before keeps it
  usage.NOWHERE = [{ repo: 'api', file: 'new.ts', line: 1, how: 'read' }];
  const said = []; corral.confirm = async (m, d) => { said.push(m, d); return false; };
  await plugin.cleanup({ ids: await ids(corral, 'NOWHERE', 'EXTRA', 'USED') }, corral);
  assert.deepEqual(corral.calls.filter((x) => x.remove).flatMap((x) => x.remove.map((e) => e.key)), ['EXTRA']);
  assert.match(said[0], /^2 selected copies have a reason/); assert.match(said[1], /NOWHERE \(repository\): used in new\.ts:1/);
  // the person knows better: a second yes deletes them too
  corral.confirm = async () => true; await plugin.cleanup({ ids: await ids(corral, 'USED', 'NO_VALUE') }, corral);
  assert.deepEqual(corral.calls.filter((x) => x.remove).at(-1).remove.map((e) => e.key).sort(), ['NO_VALUE', 'USED']);

  const c = make({ computed: { api: [{ file: 'src/env.ts', line: 4 }] } }); await plugin.check({ repo: 'api' }, c.corral); r = await plugin.scan({}, c.corral);
  assert.match(row(r, 'NOWHERE').cells.state, /src\/env\.ts:4/); assert.ok(!(await c.corral.storage.get('selection')).rows.find((x) => x.key === 'NOWHERE').removable);
  const f = make({ failed: ['api'] }); f.corral.confirm = async () => false; await plugin.check({ repo: 'api' }, f.corral); await plugin.cleanup({ ids: await ids(f.corral, 'EXTRA', 'NOWHERE') }, f.corral);
  assert.equal(f.corral.calls.filter((x) => x.remove).length, 0, 'a search that failed deletes nothing');
});

test('vault-drift: with a Corral that fits its tables, five columns whose widths fill the row, the keys together, the repository as a heading', async () => {
  const k = (environment, key) => ({ level: 'environment', environment, key, kind: 'secret', updated: '2026-12-01T00:00:00Z' });
  const corral = fakeCorral({ fleet: [{ name: 'api', dir: '/w/api', cloned: true, enabled: true }], forge: { keys: { api: [k('production', 'B_KEY'), k('production', 'A_KEY'), k('staging', 'A_KEY')] } } });
  corral.version = '9.0.0';
  corral.vault.inventory = async () => [{ scope: 'api', keys: [{ key: 'A_KEY', envs: ['prod', 'staging'] }] }];
  corral.code = { usage: async () => ({ usage: { A_KEY: [{ repo: 'api', file: 'src/a.ts', line: 3, how: 'read' }] }, computed: {}, searched: ['api'], failed: [] }) };
  await plugin.check({}, corral); const { view } = await plugin.scan({}, corral);
  assert.deepEqual(view.columns.map((c) => c.id), ['key', 'level', 'state', 'vault', 'code']);
  assert.ok(view.columns.every((c) => c.width > 0)); assert.equal(view.group, undefined, 'one repository: no heading');
  assert.deepEqual(view.rows.map((r) => `${r.cells.key.text} ${r.cells.level.text}`), ['A_KEY production', 'A_KEY staging', 'B_KEY production']);
  assert.match(view.rows[0].cells.code.sub, /^read by the code · 20/); assert.doesNotMatch(view.rows[0].cells.state.sub, /named in/, 'the place is said once');
});

/** A Corral that keeps the place of a key, with the plans given and what each forge has. */
function placed({ kind = 'github', entries = {}, conflicts = {}, missing = [], pins = {}, keys = [], vault = [] }) {
  const corral = fakeCorral({ fleet: [{ name: 'api', dir: '/w/api', cloned: true, enabled: true }], forge: { keys: { api: keys } }, files: { '/w/api/.github/workflows/ci.yml': "jobs:\n  a:\n    environment: ${{ x && 'staging' || 'production' }}\n    steps:\n      - run: ${{ secrets.DEPLOY }} ${{ secrets.INSTALL }}\n" } });
  const info = corral.forge.info; corral.forge.info = async (n) => ({ ...(await info(n)), kind, label: kind });
  corral.vault.targets = async (_r, env) => ({ entries: entries[env] || [], missing, conflicts: conflicts[env] || [], pins, kind });
  corral.vault.inventory = async () => [{ scope: 'api', keys: vault.map((key) => ({ key, envs: ['staging', 'prod'] })) }];
  corral.version = '4.2.0'; corral.placed = []; corral.vault.place = async (...a) => { corral.placed.push(a); return true; };
  corral.sent = []; corral.forge.publish = async (_r, env, k) => { corral.sent.push([env, ...k]); return { sent: k, empty: [], failed: [] }; };
  return corral;
}
const E = (key, environment, why = '') => ({ key, secret: true, level: environment ? 'environment' : 'repository', environment, why });
const F = (key, environment = '', kind = 'secret') => ({ level: environment ? 'environment' : 'repository', environment, key, kind, updated: new Date().toISOString() });

test('vault-drift: one line per key, its destination, and what stands at each place', async () => {
  const corral = placed({ vault: ['DEPLOY', 'INSTALL', 'DB', 'BOTH'],
    entries: { staging: [E('DEPLOY', 'staging'), E('INSTALL', ''), E('BOTH', 'staging')], prod: [E('DEPLOY', 'production'), E('INSTALL', ''), E('BOTH', 'production'), E('BOTH', '')] },
    conflicts: { staging: [{ key: 'DB', secret: true, envs: ['staging', 'prod'] }], prod: [{ key: 'DB', secret: true, envs: ['staging', 'prod'] }] },
    keys: [F('DEPLOY'), F('INSTALL'), F('INSTALL', 'production'), F('DB'), F('BOTH'), F('BOTH', 'staging'), F('BOTH', 'production'), F('OLD')] });
  const { view } = await plugin.check({ repo: 'api' }, corral);
  const line = (k) => view.rows.find((r) => r.cells.key.text === k), cells = (k) => ['goes', 'repository', 'staging', 'production'].map((c) => line(k).cells[c]?.text || '');
  assert.equal(new Set(view.rows.map((r) => r.cells.key.text)).size, view.rows.length, 'a key has one line');
  assert.deepEqual(cells('DEPLOY'), ['One per environment', 'to move', 'missing', 'missing']); assert.deepEqual(cells('INSTALL'), ['One value', 'in place', '', 'extra copy']);
  assert.deepEqual(cells('DB'), ['To choose', 'to choose', '', '']); assert.deepEqual(cells('BOTH'), ['Both', 'in place', 'in place', 'in place']); assert.equal(cells('OLD')[0], 'Nowhere');
  assert.equal(view.rows[0].cells.key.text, 'DB', 'what waits for a choice comes first'); assert.match(line('DEPLOY').facets.group, /Environments staging and production/);
  const act = (k, c) => line(k).actions.find((a) => a.command === c); assert.equal(line('DB').actions[0].command, 'place'); assert.equal(act('DEPLOY', 'remove-copies'), undefined, 'the only copy in service is never offered for deletion'); assert.equal(act('DEPLOY', 'settle').args.envs, 'staging,prod');
  await plugin.settle(act('DEPLOY', 'settle').args, corral); assert.deepEqual(corral.sent, [['staging', 'DEPLOY'], ['prod', 'DEPLOY']]);
  await plugin.place({ repo: 'api', key: 'DB', place: 'auto', from: 'prod' }, corral); assert.deepEqual(corral.placed, [['api', 'DB', '', 'prod']]);
  let gone = []; corral.forge.remove = async (l) => { gone = l; return { removed: l, failed: [] }; };
  await plugin['remove-copies'](act('INSTALL', 'remove-copies').args, corral); assert.deepEqual(gone.map((x) => x.environment), ['production']);
  // a line ticked stands for all its copies
  const again = (await plugin.check({ repo: 'api' }, corral)).view; await plugin['publish-selected']({ ids: again.rows.find((r) => r.cells.key.text === 'DEPLOY').id }, corral); assert.deepEqual(corral.sent.slice(2).sort(), [['prod', 'DEPLOY'], ['staging', 'DEPLOY']]);
  const copies = (await plugin.check({ repo: 'api', view: 'copies' }, corral)).view; assert.ok(copies.columns.some((c) => c.id === 'level')); assert.ok(copies.actions.some((a) => a.navigation && a.active && a.label === 'Every copy'));
});

test('vault-drift: each forge in its own words', async () => {
  const of = async (kind) => (await plugin.check({ repo: 'api' }, placed({ kind, vault: ['K'], entries: { staging: [E('K', 'staging')], prod: [E('K', 'production')] }, keys: [] }))).view;
  assert.match((await of('gitlab')).rows[0].facets.group, /scope staging and production/); assert.match((await of('gitlab')).foot, /comes before \*/);
  for (const kind of ['gitea', 'forgejo']) assert.match((await of(kind)).rows[0].facets.group, /KEY__STAGING/);
});

test('vault-drift: as many environments as the vault has, and the organization with its own column', async () => {
  const setup = (list, more = {}) => { const c = placed({ vault: ['DEPLOY', 'SHARED'], entries: Object.fromEntries(list.filter((e) => e.forge).map((e) => [e.id, [E('DEPLOY', e.forge), { ...E('SHARED', ''), level: more.level || 'repository', why: more.why || '' }]])), keys: more.keys || [F('DEPLOY', 'qa'), F('DEPLOY', 'production-eu')], pins: { SHARED: { place: 'organization' } } });
    c.vault.environments = async () => list; c.vault.inventory = async () => [{ scope: 'api', keys: ['DEPLOY', 'SHARED'].map((key) => ({ key, envs: list.map((e) => e.id) })) }];
    const info = c.forge.info; c.forge.info = async (n) => ({ ...(await info(n)), orgLevel: !!more.org, orgWhy: more.org ? '' : 'private repository on the free plan' }); return c; };
  const four = [{ id: 'dev', forge: '' }, { id: 'qa', forge: 'qa' }, { id: 'staging', forge: 'staging' }, { id: 'eu', forge: 'production-eu' }, { id: 'prod', forge: 'production' }];
  let v = (await plugin.check({ repo: 'api' }, setup(four, { why: 'the organization is out of reach: plan of the forge' }))).view; const line = (k) => v.rows.find((r) => r.cells.key.text === k);
  assert.deepEqual(v.columns.map((c) => c.id), ['key', 'goes', 'repository', 'qa', 'staging', 'production-eu', 'production'], 'no column for an organization out of reach');
  assert.deepEqual(['qa', 'staging', 'production-eu', 'production'].map((e) => line('DEPLOY').cells[e].text), ['in place', 'missing', 'in place', 'missing']);
  assert.match(line('SHARED').cells.goes.sub, /out of reach/); const place = line('SHARED').actions.find((a) => a.command === 'place'); assert.match(place.confirm, /free plan/); assert.deepEqual(place.fields[1].options.map((o) => o.value), ['none', 'qa', 'staging', 'eu', 'prod']);
  // the day the organization can be used: its column, and the copy of the repository to move
  v = (await plugin.check({ repo: 'api' }, setup(four, { org: true, level: 'organization', keys: [F('SHARED')] }))).view;
  assert.ok(v.columns.some((c) => c.id === 'organization')); assert.deepEqual([line('SHARED').cells.goes.text, line('SHARED').cells.organization.text, line('SHARED').cells.repository.text], ['Organization', 'missing', 'to move']);
  v = (await plugin.check({ repo: 'api' }, setup(four, { org: true, level: 'organization', keys: [F('SHARED'), { ...F('SHARED'), level: 'organization' }] }))).view;
  assert.deepEqual([line('SHARED').cells.organization.text, line('SHARED').cells.repository.text], ['in place', 'extra copy']); assert.ok(line('SHARED').actions.some((a) => a.command === 'remove-copies' && /hides it/.test(a.confirm)));
  // more than four: one column counts them and names those with something to see
  v = (await plugin.check({ repo: 'api' }, setup([...four, { id: 'us', forge: 'production-us' }]))).view; assert.deepEqual(v.columns.map((c) => c.id), ['key', 'goes', 'repository', 'environments']);
  assert.equal(line('DEPLOY').cells.environments.text, '2 of 5 in place'); assert.match(line('DEPLOY').cells.environments.sub, /missing: staging, production, production-us/);
});


const two = () => {
  const fleet = ['b', 'a'].map((name) => ({ name, dir: `/w/${name}`, cloned: true, enabled: true })), key = (k) => ({ level: 'repository', environment: '', key: k, kind: 'secret', updated: '2026-12-01T00:00:00Z' });
  const corral = fakeCorral({ fleet, forge: { keys: { a: [key('TOKEN'), key('OLD')], b: [key('TOKEN')] } } }), shown = [], read = [], keys = corral.forge.keys, targets = corral.vault.targets;
  corral.show = async (v) => { shown.push(structuredClone(v)); };
  corral.forge.keys = async (repo, o) => { read.push([repo, o.maxAge]); return keys(repo); };
  corral.vault.targets = async (repo, env) => { read.push([repo, env]); void targets; return { entries: [{ key: 'TOKEN', secret: true, level: 'repository', environment: '' }], missing: [] }; };
  corral.vault.inventory = async () => [{ scope: 'shared', keys: [{ key: 'TOKEN', envs: ['staging', 'prod'] }] }];
  return { corral, shown, read };
};

test('vault-drift: one repository at a time, chosen in a list, and nothing read twice', async () => {
  const { corral, shown, read } = two(), list = (v) => v.actions.find((a) => a.inline), names = (v) => v.rows.map((r) => r.cells.key);
  let { view } = await plugin.check({}, corral);
  assert.equal(read.length, 0, 'nothing is read before the choice'); assert.match(view.empty, /Choose a repository/); assert.deepEqual(list(view).fields[0].options.map((o) => o.value), ['', 'a', 'b']);
  ({ view } = await plugin.check({ ...list(view).args, repo: 'a' }, corral));
  assert.deepEqual([...new Set(read.map(([r]) => r))], ['a'], 'the other one is not read'); assert.deepEqual(names(view).sort(), ['OLD', 'TOKEN']); assert.equal(view.repo, 'a');
  assert.equal(shown[0].line, 'reading a'); assert.equal(list(view).fields[0].value, 'a'); assert.ok(!view.filters.some((f) => f.id === 'repo'));
  // shown again, in another form, or after another repository: what was read is enough
  read.length = shown.length = 0; await plugin.check({}, corral); await plugin.check({ view: 'copies' }, corral); assert.deepEqual([read, shown], [[], []]);
  await plugin.check({ repo: 'b' }, corral); read.length = 0; await plugin.check({ repo: 'a' }, corral); await plugin.check({}, corral); assert.deepEqual(read, []);
  // the vault moved: compared again, without asking the forge more than it must
  corral.vault.inventory = async () => [{ scope: 'shared', keys: [{ key: 'TOKEN', envs: ['staging', 'prod'] }, { key: 'OLD', envs: ['prod'] }] }];
  shown.length = 0; await plugin.check({ repo: 'a' }, corral); assert.deepEqual(read.filter(([, x]) => typeof x === 'number'), [['a', 600]]);
  assert.equal(shown[0].rows.length, 2, 'what was known is there while it reads'); assert.ok(shown[0].rows.every((r) => !r.actions.some((x) => x.command === 'remove')));
  // asked for, or too old
  read.length = 0; await plugin.check(view.actions.find((a) => a.label === 'Read again').args, corral); assert.ok(read.some(([r, x]) => r === 'a' && x === 0));
  const table = await corral.storage.get('table'); table.parts.a.at = new Date(Date.now() - 11 * 60000).toISOString(); read.length = 0; await plugin.check({ repo: 'a' }, corral); assert.ok(read.length && read.every(([r]) => r === 'a'));
  // out of reach: what was known stays, nothing can be deleted
  corral.forge.info = async () => { throw Error('offline'); }; ({ view } = await plugin.check({ repo: 'a', fresh: 'yes' }, corral)); assert.match(view.problems[0], /offline/); assert.equal(view.rows.length, 2); assert.ok(view.rows.every((r) => !r.actions.some((x) => x.command === 'remove')));
});

test('vault-drift: what was deleted leaves the table at once, even when the forge still lists it', async () => {
  const { corral, read } = two(); const { view } = await plugin.check({ repo: 'a' }, corral), row = view.rows.find((r) => r.cells.key === 'OLD');
  const lines = corral.lines; let after = await plugin.cleanup({ ids: view.rows.map((r) => r.id).join(',') }, corral);
  assert.deepEqual(after.view.rows.map((r) => r.cells.key), ['TOKEN']); assert.match(after.view.notes[0], /1 deleted/);
  assert.match(lines.map((l) => l.text).join('\n'), /Nothing to delete for TOKEN \(published\)/);
  assert.deepEqual((await plugin.check({ repo: 'a', fresh: 'yes' }, corral)).view.rows.map((r) => r.cells.key), ['TOKEN']); assert.ok(read.length); assert.ok(row);
  // refused by the forge: said once, with the reason, and the line stays
  const b = two(); let v = (await plugin.check({ repo: 'a' }, b.corral)).view; b.corral.forge.remove = async (l) => ({ removed: [], failed: l.map((x) => ({ ...x, why: 'HTTP 403' })) });
  after = await plugin.cleanup({ ids: v.rows.find((r) => r.cells.key === 'OLD').id }, b.corral);
  assert.equal(after.view.rows.length, 2); assert.match(b.corral.lines.at(-1).text, /Not deleted, HTTP 403: OLD/); assert.equal(after.view.notes[0], 'nothing was deleted');
});
