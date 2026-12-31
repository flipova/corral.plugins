'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const { environmentOf, reviewRows, pipelineRows, review, stripeOf } = require('../review.cjs');
const plugin = require('../index.cjs');

const CI = 'version: 3\nenvironments:\n  alpha: staging\n  beta: staging\n  rc: staging\n  latest: production\ntracks:\n';
const cell = (at, env, state, more = {}) => ({ level: at === 'repository' ? at : 'environment', environment: at === 'repository' ? '' : at, env, state, there: ['ok', 'different', 'extra', 'kept'].includes(state), kind: 'variable', updated: '', ...more });
const key = (name, cells, more = {}) => ({ key: name, kind: 'variable', expected: true, scope: 'site', place: 'environment', from: '', optional: false, note: '', url: '', kept: null, inVault: true, cells, ...more });
/** What Corral answers for a repository: the template, the vault and the forge compared. */
const checked = (rows, problems = []) => ({ governed: true, kind: 'github', label: 'GitHub', at: '', problems, rows });
const ROWS = [
  key('CLOUDFLARE_API_TOKEN', [cell('staging', 'staging', 'missing'), cell('production', 'prod', 'ok')], { kind: 'secret', scope: 'shared' }),
  key('VITE_SUPABASE_URL', [cell('repository', 'staging', 'ok'), cell('staging', 'staging', 'ok'), cell('production', 'prod', 'empty')], { place: 'both', from: 'staging', note: 'Supabase URL' }),
  key('EAS_IOS', [cell('production', 'prod', 'empty')], { optional: true }),
  key('CORRAL_RUNS_ON', [cell('repository', '', 'kept')], { expected: false, place: '', kept: { rule: 'CORRAL_RUNS_ON', why: '' } }),
];

test('review: the environment of a channel comes from ci/ci.yml', () => {
  assert.deepEqual(environmentOf('latest', CI), { github: 'production', vault: 'prod' });
  assert.deepEqual(environmentOf('rc', CI), { github: 'staging', vault: 'staging' });
  assert.deepEqual(environmentOf('beta', ''), { github: 'staging', vault: 'staging' });
  assert.deepEqual(environmentOf('rc', 'environments:\n  rc: qa\n', [{ id: 'dev', forge: '' }, { id: 'recette', forge: 'qa' }]), { github: 'qa', vault: 'recette' }, 'an environment of the vault under its own name');
});

test('review: the lines are those of Vault and forge, for the environment of the channel', () => {
  const rows = reviewRows({ check: checked(ROWS), env: 'prod', githubEnv: 'production' }), at = (k, env = 'prod') => { const r = rows.find((x) => x.key === k && x.env === env); return r && [r.vault, r.github, r.blocking]; };
  assert.deepEqual(rows.map((r) => `${r.key}|${r.env}`), ['VITE_SUPABASE_URL|prod', 'CLOUDFLARE_API_TOKEN|prod', 'EAS_IOS|prod', 'VITE_SUPABASE_URL|staging'], 'what blocks comes first; staging is there because the checks read it');
  assert.deepEqual(at('CLOUDFLARE_API_TOKEN'), ['set', 'published', false]); assert.deepEqual(at('VITE_SUPABASE_URL'), ['missing', 'none', true]); assert.deepEqual(at('EAS_IOS'), ['missing', 'none', false], 'optional in the template'); assert.equal(at('CORRAL_RUNS_ON'), undefined);
  const more = reviewRows({ check: checked([key('GONE', [cell('production', 'prod', 'empty', { there: true })]), key('TWO', [cell('repository', '', 'choose')]), key('OLD', [cell('production', 'prod', 'different')])]), env: 'prod', githubEnv: 'production' });
  assert.deepEqual(more.map((r) => [r.key, r.vault, r.github, r.blocking]), [['TWO', 'choose', 'none', true], ['GONE', 'missing', 'published', false], ['OLD', 'set', 'different', false]], 'what the forge already has does not block');
  assert.ok(reviewRows({ check: checked([key('A', [cell('production', 'prod', 'missing')])], ['HTTP 403']), env: 'prod', githubEnv: 'production' }).every((r) => r.github === 'unknown' && !r.blocking), 'a forge half read says nothing is missing');
});

test('review: a template without places, the pipelines decide', () => {
  const targets = { entries: [{ key: 'A', secret: true, origin: 'shared', referenced: true }, { key: 'B', referenced: false }], missing: [{ key: 'C', kind: 'variable' }, { key: 'D', kind: 'secret' }] };
  const rows = pipelineRows({ repo: 'site', env: 'prod', githubEnv: 'production', targets, found: [{ key: 'D', level: 'repository' }, { key: 'A', level: 'environment', environment: 'staging' }] });
  assert.deepEqual(rows.map((r) => [r.key, r.scope, r.vault, r.github, r.blocking]), [['A', 'shared', 'set', 'missing', true], ['C', 'site', 'missing', 'none', true], ['D', 'site', 'missing', 'published', false]]);
});

test('review: the Stripe catalogue of a repository', async () => {
  const csv = '\uFEFFproduct;product_name;price_key\na;A;a_monthly\na;A;a_yearly\nb;B;b_once\n';
  const corral = fakeCorral({ files: { '/w/backend/supabase/stripe/catalog.csv': csv, '/w/bad/supabase/stripe/catalog.csv': 'x,y\n' } });
  assert.deepEqual(await stripeOf(corral, '/w/backend'), { products: 2, prices: 3 });
  assert.match((await stripeOf(corral, '/w/bad')).error, /no product and price_key/);
  assert.equal(await stripeOf(corral, '/w/none'), null);
});

test('release-flow: one click asks what the vault lacks, writes it, sends it to the forge, then releases', async () => {
  const eco = { problems: [], isolated: [], waves: [['site']], nodes: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true, deps: [], dependents: [], wave: 0, kind: 'app' }] };
  const corral = fakeCorral({
    fleet: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }],
    ecosystem: eco,
    release: { site: { latest: 'v1.0.0', commits: 3, bump: 'minor' } },
    files: { '/w/site/ci/ci.yml': CI },
    forge: { check: { site: checked(ROWS) }, call: (repo, route) => (route === '/' ? { default_branch: 'main' } : null) },
  });
  corral.vault.inventory = async () => [];
  let written;
  corral.vault.fill = async (entries) => { written = entries; corral.forge.check = async () => checked([ROWS[0], key('VITE_SUPABASE_URL', [cell('repository', 'staging', 'missing'), cell('production', 'prod', 'missing')], { place: 'both' })]); return { set: entries, pending: [], kept: [] }; };
  const first = await plugin.release({ target: 'site', channel: 'latest', kind: 'advised' }, corral);
  assert.equal(first.view.title, 'Before the release');
  assert.ok(!corral.calls.some((c) => c.forge?.endsWith('/dispatches')), 'nothing dispatched before the keys');
  const go = first.view.actions[0];
  assert.equal(go.command, 'prepare');
  assert.match(go.label, /^Fill, send to the forge and release site v1\.1\.0$/);
  assert.deepEqual(go.fields.map((f) => [f.label.split(' · ')[0], f.type]), [['VITE_SUPABASE_URL', 'text']], 'the blocking key only (EAS_IOS is optional)');
  await plugin.prepare({ k0: ' https://x.supabase.co ' }, corral);
  assert.deepEqual(written.map((e) => [e.key, e.env, e.value]), [['VITE_SUPABASE_URL', 'prod', 'https://x.supabase.co']]);
  assert.deepEqual(corral.calls.filter((c) => c.publish).map((c) => [c.publish.env, c.publish.keys]), [['prod', ['VITE_SUPABASE_URL']], ['staging', ['VITE_SUPABASE_URL']]], 'sent by the flow, each value with its environment of the vault');
  const run = corral.calls.find((c) => c.forge === 'POST /actions/workflows/release.yml/dispatches');
  assert.deepEqual(run.body, { ref: 'main', inputs: { release: 'minor', channel: 'latest' } });
});

test('release-flow: the ecosystem goes by dependencies, several at once, and one failure stops only what needs it', async () => {
  const node = (name, deps, wave) => ({ name, dir: `/w/${name}`, cloned: true, enabled: true, deps, dependents: [], wave });
  const eco = { problems: [], isolated: [], waves: [['a', 'b'], ['c', 'd']], nodes: [node('a', [], 0), node('b', [], 0), node('c', ['a'], 1), node('d', ['b'], 1)] };
  const release = Object.fromEntries(['a', 'b', 'c', 'd'].map((n) => [n, { latest: 'v1.0.0', commits: 1, bump: 'patch', tags: [{ name: 'v1.0.0', series: true, onForge: true }] }]));
  const done = [{ status: 'completed', conclusion: 'success', event: 'push', head_branch: 'v1.0.1' }];
  const runs = { a: done, c: done, b: [{ status: 'completed', conclusion: 'failure', event: 'workflow_dispatch', head_branch: 'main', html_url: 'u' }] };
  const dispatched = [];
  const corral = fakeCorral({ ecosystem: eco, release, forge: { call: (repo, route, init = {}) => {
    if (route.endsWith('/dispatches')) { dispatched.push(repo); return null; }
    if (route.includes('/runs')) return { workflow_runs: (runs[repo] || [{ status: 'in_progress', conclusion: null, event: 'workflow_dispatch' }]).map((r) => ({ created_at: '9999', ...r })) };
    return null;
  } } });
  const r = await plugin.run({ reviewed: '1' }, corral);
  assert.deepEqual(dispatched.slice(0, 2).sort(), ['a', 'b'], 'the first two at once');
  assert.ok(dispatched.includes('c'), 'c starts as soon as a is delivered, without waiting for b');
  assert.ok(!dispatched.includes('d'), 'd waits on b, which failed');
  assert.ok(corral.lines.some((l) => /Failed: b; waiting on them: d/.test(l.text)));
  assert.ok(r.view);
});

test('release-flow: a value typed in the review goes to the vault, the review comes back', async () => {
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }], files: { '/w/site/ci/ci.yml': CI } });
  corral.list = async () => [];
  let written;
  corral.vault.fill = async (entries) => { written = entries; return { set: entries, pending: [], kept: [] }; };
  await corral.storage.set('review', { repos: [{ name: 'site', dir: '/w/site' }], channel: 'latest', command: 'release', args: { target: 'site' }, label: 'Release site' });
  const r = await plugin.fill({ repo: 'site', scope: 'site', key: 'VITE_SUPABASE_URL', env: 'prod', value: ' https://x.supabase.co ', secret: '' }, corral);
  assert.deepEqual(written, [{ scope: 'site', key: 'VITE_SUPABASE_URL', env: 'prod', value: 'https://x.supabase.co', secret: false, note: '', url: '' }]);
  assert.equal(r.view.title, 'Review before the release');
  await plugin.stripe({ repo: 'flipova.backend', env: 'prod', apply: '1' }, corral);
  assert.ok(corral.calls.some((c) => c.run === 'vault run --env prod --repo flipova.backend -- node scripts/stripe-sync.mjs --apply'));
});

test('release-flow: a tag that only the clone holds is not the latest version', async () => {
  const eco = { problems: [], isolated: [], waves: [['corral']], nodes: [{ name: 'corral', dir: '/w/corral', cloned: true, enabled: true, deps: [], dependents: [], wave: 0 }] };
  const tags = ['v4.0.0', 'v3.2.7', 'v3.2.6'].map((name) => ({ name, series: true }));
  const corral = fakeCorral({
    ecosystem: eco,
    release: { corral: { latest: 'v4.0.0', commits: 61, bump: 'minor', tags } },
    exec: {
      'git ls-remote': { stdout: 'a\trefs/tags/v3.2.6\nb\trefs/tags/v3.2.7\n' },
      'git rev-list --count --no-merges v3.2.7..HEAD': { stdout: '4\n' },
    },
  });
  const flow = await plugin.flow({ channel: 'latest', kind: 'advised' }, corral);
  const node = flow.view.nodes.find((n) => n.id === 'corral');
  assert.equal(node.sub, 'v3.2.7 → v3.3.0 · 4 commit(s)');
  assert.match(node.detail.how, /Only in this clone, never pushed: v4\.0\.0/);
  const drop = node.actions.find((a) => a.command === 'droptags');
  assert.ok(drop?.confirm.includes('Nothing changes on the forge'));
  await plugin.droptags({ target: 'corral' }, corral);
  assert.ok(corral.calls.some((c) => c.line === 'git tag -d v4.0.0'));
});

test('review: a vault that stays closed stops everything, and never says that a key is missing', async () => {
  const eco = { problems: [], isolated: [], waves: [['site']], nodes: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true, deps: [], dependents: [], wave: 0 }] };
  const corral = fakeCorral({ fleet: [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }], ecosystem: eco, release: { site: { latest: 'v1.0.0', commits: 3, bump: 'minor' } }, forge: { check: { site: checked(ROWS) } } });
  for (const inventory of [async () => { throw new Error('The vault is locked.'); }, async () => null]) {
    corral.vault.inventory = inventory;
    await assert.rejects(plugin.release({ target: 'site' }, corral), /Nothing was checked nor released/); await assert.rejects(plugin.run({}, corral), /Nothing was checked nor released/); await assert.rejects(plugin.review({ target: 'site' }, corral), /Nothing was checked/);
  }
  assert.ok(!corral.calls.some((c) => c.check || c.publish || c.forge?.endsWith('/dispatches')));
});

test('review: a slow passphrase is waited for; a forge out of reach is said, its keys are not guessed; a shared key is asked once', async () => {
  const repos = ['a', 'b'].map((name) => ({ name, dir: `/w/${name}`, cloned: true, enabled: true })), shared = key('TOKEN', [cell('production', 'prod', 'empty')], { scope: 'shared', kind: 'secret' });
  const eco = { problems: [], isolated: [], waves: [['a', 'b']], nodes: repos.map((r) => ({ ...r, deps: [], dependents: [], wave: 0 })) }, release = Object.fromEntries(repos.map((r) => [r.name, { latest: 'v1.0.0', commits: 1, bump: 'patch' }]));
  const corral = fakeCorral({ fleet: repos, ecosystem: eco, release, forge: { check: { a: checked([shared]), b: checked([shared]) } } });
  corral.vault.inventory = () => new Promise((ok) => { setTimeout(() => ok([]), 200); });
  const { view } = await plugin.run({}, corral); assert.deepEqual(view.rows.map((r) => [r.cells.key, r.cells.repo]), [['TOKEN', '2 repositories']]); assert.equal(view.actions[0].fields.length, 1);
  await plugin.vault(view.actions.find((a) => a.command === 'vault').args, corral); assert.ok(corral.calls.some((c) => /^plugin run vault-drift check --repo [ab]$/.test(c.run)));
  corral.forge.check = async () => { throw new Error('offline'); };
  const out = await review(corral, repos, 'latest'); assert.deepEqual(out.map((r) => [r.read, r.why, r.rows.length]), [[false, 'offline', 0], [false, 'offline', 0]]);
});

test('release-flow: opens without asking anything, and a second opening answers from what it read', async () => {
  const manifest = require('../corral-plugin.json');
  assert.ok(manifest.contributes.commands.every((c) => !c.args), 'no command asks its options in a dialog');
  const eco = { problems: [], isolated: [], waves: [['a', 'b']], nodes: ['a', 'b'].map((name) => ({ name, dir: `/w/${name}`, cloned: true, enabled: true, deps: [], dependents: [], wave: 0 })) };
  let reads = 0;
  const corral = fakeCorral({ ecosystem: eco });
  corral.release = async () => { reads++; return { latest: 'v1.0.0', commits: 1, bump: 'patch', tags: [{ name: 'v1.0.0', series: true, onForge: true }] }; };
  await plugin.flow({}, corral);
  assert.equal(reads, 2);
  const again = await plugin.flow({ channel: 'rc' }, corral);
  assert.equal(reads, 2, 'a channel changed is computed, not read again');
  assert.equal(again.view.nodes.find((n) => n.id === 'a').sub, 'v1.0.0 → v1.0.1-rc.1 · 1 commit(s)');
  assert.ok(!corral.calls.some((c) => c.line?.startsWith('git ls-remote')), 'the forge tags given by Corral are used');
  await plugin.flow({ fresh: '1' }, corral);
  assert.equal(reads, 4, 'Refresh reads again');
});

test('release-flow: a self-hosted runner that is offline is said before anything waits in the queue', async () => {
  const eco = { problems: [], isolated: [], waves: [['a']], nodes: [{ name: 'a', dir: '/w/a', cloned: true, enabled: true, deps: [], dependents: [], wave: 0 }] };
  const corral = fakeCorral({
    ecosystem: eco,
    release: { a: { latest: 'v1.0.0', commits: 2, bump: 'patch', tags: [{ name: 'v1.0.0', series: true, onForge: true }] } },
    forge: { call: (repo, route) => ({
      '/org/actions/variables/CORRAL_RUNS_ON': { name: 'CORRAL_RUNS_ON', value: '["self-hosted","linux","corral"]' },
      '/org/actions/runners?per_page=100': { total_count: 1, runners: [{ status: 'offline', busy: false }] },
    })[route] || null },
  });
  const flow = await plugin.flow({}, corral);
  assert.match(flow.view.problems[0], /^a runs on a self-hosted runner \(CORRAL_RUNS_ON\) and none is online/);
  assert.ok(flow.view.actions.some((x) => x.command === 'runners'));
});

test('release-flow: every runner that can take the jobs is busy, the way to add some is said', async () => {
  const labels = (...l) => l.map((name) => ({ name }));
  const corral = fakeCorral({
    ecosystem: { problems: [], isolated: [], waves: [['a']], nodes: [{ name: 'a', dir: '/w/a', cloned: true, enabled: true, deps: [], dependents: [], wave: 0 }] },
    release: { a: { latest: 'v1.0.0', commits: 2, bump: 'patch', tags: [{ name: 'v1.0.0', series: true, onForge: true }] } },
    forge: { call: (repo, route) => ({
      '/org/actions/variables/CORRAL_RUNS_ON': { value: '["self-hosted","linux","corral"]' },
      '/org/actions/runners?per_page=100': { runners: [
        { status: 'online', busy: true, labels: labels('self-hosted', 'Linux', 'corral') },
        { status: 'online', busy: false, labels: labels('self-hosted', 'Windows', 'corral') }] },
    })[route] || null },
  });
  const flow = await plugin.flow({}, corral);
  assert.match(flow.view.problems[0], /^Every self-hosted runner is busy \(1\/1\): a waits .*Runners on this computer/);
});

test('release-flow: the local runner containers are started when the pipelines wait for a self-hosted runner', async () => {
  const corral = fakeCorral({
    exec: {
      'docker ps': { stdout: 'corral-runner-ab12\texited\n' },
      'docker inspect': { stdout: 'PATH=/usr/bin\nCORRAL_COUNT=3\n' },
    },
  });
  await plugin.wakeRunners(corral, { selfHosted: ['a'], online: 0, busy: 0, total: 1, known: true }, { pause: 0 });
  assert.ok(corral.calls.some((c) => c.line === 'docker start corral-runner-ab12'));
  assert.ok(corral.lines.some((l) => /corral-runner-ab12: started \(3 job\(s\) side by side\)/.test(l.text)));
});
