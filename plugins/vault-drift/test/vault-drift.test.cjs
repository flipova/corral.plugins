'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');
const T = require('../template.cjs');

const ENVS = [{ id: 'dev', forge: '' }, { id: 'staging', forge: 'staging' }, { id: 'prod', forge: 'production' }];
const cell = (at, state, more = {}) => ({ level: ['repository', 'dependabot', 'organization'].includes(at) ? at : 'environment', environment: ['repository', 'dependabot', 'organization'].includes(at) ? '' : at, env: { staging: 'staging', production: 'prod' }[at] || '', state, there: !['missing', 'empty'].includes(state), updated: '2026-12-01T00:00:00Z', kind: 'secret', ...more });
const row = (key, place, cells, more = {}) => ({ key, kind: 'secret', expected: true, scope: 'api', place, from: '', optional: false, note: '', url: '', kept: null, inVault: true, cells, ...more });
const ROWS = [
  row('DEPLOY', 'environment', [cell('staging', 'ok'), cell('production', 'missing'), cell('repository', 'extra')]),
  row('GOOD', 'repository', [cell('repository', 'ok'), cell('dependabot', 'ok')], { scope: 'shared', from: 'prod' }),
  row('EMPTY', 'environment', [cell('staging', 'ok'), cell('production', 'empty')]),
  row('OPTION', 'repository', [cell('repository', 'empty')], { optional: true }),
  row('TWO', 'repository', [cell('repository', 'choose')]),
  row('NEW', '', []),
  row('OLD', '', [cell('repository', 'extra')], { expected: false, scope: '', inVault: false }),
  row('PLAIN', '', [cell('staging', 'extra', { kind: 'variable' })], { kind: 'variable', expected: false, scope: '', inVault: false }),
  row('CORRAL_RUNS_ON', '', [cell('repository', 'kept', { kind: 'variable' })], { kind: 'variable', expected: false, scope: '', kept: { rule: 'CORRAL_RUNS_ON', why: 'the machines' } }),
];
const FILE = 'flipova/corral.vault-template.json';
const TEMPLATE = { keep: { CORRAL_RUNS_ON: 'the machines' }, shared: { GOOD: { envs: ['staging', 'prod'], secret: true, place: 'repository', from: 'prod', repos: ['api'] } }, repos: { api: {
  DEPLOY: { envs: ['staging', 'prod'], secret: true, place: 'environment' }, EMPTY: { envs: ['staging', 'prod'], secret: true, place: 'environment' }, LOCAL: { envs: ['dev', 'prod'], secret: true, place: 'vault', note: 'where' }, OPTION: { envs: ['prod'], secret: true, place: 'repository', optional: true } } } };
const INVENTORY = [{ scope: 'shared', keys: [{ key: 'GOOD', envs: ['staging', 'prod'] }] }, { scope: 'api', keys: [{ key: 'DEPLOY', envs: ['staging', 'prod'] }, { key: 'EMPTY', envs: ['staging'] }, { key: 'LOCAL', envs: ['prod'] }] }];
const make = (more = {}) => {
  const corral = fakeCorral({ fleet: ['site', 'api'].map((name) => ({ name, dir: `/w/${name}`, cloned: true, enabled: true })), files: { [FILE]: JSON.stringify(more.template || TEMPLATE), ...more.files }, forge: { check: { api: { governed: true, kind: 'github', label: 'GitHub', at: new Date().toISOString(), problems: [], rows: ROWS, org: { allowed: false }, ...more.check } }, keys: more.keys, apply: more.apply } });
  corral.done = []; corral.list = async (d) => (d === '.' ? ['flipova', 'api'] : d === 'flipova' ? ['repos.txt'] : []); corral.vault.inventory = async () => more.inventory || INVENTORY; corral.vault.declare = async (e) => { corral.done.push(['declare', e]); return { added: e }; };
  const write = corral.writeFile; corral.writeFile = async (f, t) => { await write(f, t); return true; };
  corral.vault.environments = async () => ENVS;
  for (const k of ['place', 'keep', 'expect', 'describe']) corral.vault[k] = async (...a) => { corral.done.push([k, ...a]); return k === 'describe' ? { described: 3 } : more.no !== true; };
  corral.vault.fill = async (e) => { corral.done.push(['fill', e]); return { set: e, pending: [], kept: [] }; };
  return corral;
};
const line = (view, key) => view.rows.find((r) => r.id === key), act = (view, key, command) => line(view, key).actions.find((a) => a.command === command), top = (view, label) => view.actions.find((a) => a.label === label);

test('every repository: what the vault lacks, per environment, without reading the forge', async () => {
  const corral = make(), { view } = await plugin.check({}, corral), cells = (k) => ['dev', 'staging', 'prod'].map((c) => line(view, k).cells[c]?.text || '');
  assert.equal(corral.calls.filter((c) => c.check).length, 0); assert.deepEqual(view.rows.map((r) => r.id), ['api', 'site']);
  assert.deepEqual(cells('api'), ['1 to fill', 'complete', '1 to fill']); assert.equal(line(view, 'api').cells.prod.sub, 'EMPTY'); assert.deepEqual(cells('site'), ['', '', '']);
  assert.deepEqual(line(view, 'api').actions[0].args, { repo: 'api' }); assert.deepEqual(view.actions.find((a) => a.inline).fields[0].options.map((o) => o.value), ['', 'api', 'site']);
  await plugin.align({ ids: 'api,site' }, corral); assert.deepEqual(corral.calls.filter((c) => c.apply).map((c) => c.apply), ['api', 'site']); await assert.rejects(plugin.align({}, corral), /Tick/);
});

test('a vault that stays closed is said; nothing is called missing', async () => {
  const corral = make(); corral.vault.inventory = async () => { throw new Error('The vault is locked.'); };
  let v = (await plugin.check({}, corral)).view; assert.equal(v.rows.length, 0); assert.match(v.problems[0], /locked/); assert.match(v.empty, /was not read/); assert.ok(top(v, 'Open the vault'));
  v = (await plugin.check({ repo: 'api' }, corral)).view; assert.equal(v.rows.length, 0); assert.match(v.problems[0], /locked/); assert.equal(corral.calls.filter((c) => c.check).length, 0);
});

test('one repository, chosen in a list; the others are never read', async () => {
  const corral = make(); await plugin.check({ repo: 'api' }, corral); const { view } = await plugin.check({ repo: 'api', fresh: 'yes' }, corral); assert.equal(view.repo, 'api');
  assert.deepEqual(corral.calls.filter((c) => c.check).map((c) => [c.check, c.maxAge]), [['api', 600], ['api', 0]]);
});

test('the keys kept in the vault only, and dev, are on the same screen', async () => {
  const { view } = await plugin.check({ repo: 'api' }, make()), l = line(view, 'LOCAL');
  assert.deepEqual([l.cells.goes.text, l.cells.production.text, l.cells.dev.text], ['Vault only', 'in the vault', 'no value']); assert.deepEqual(view.columns.map((c) => c.id).slice(2), ['repository', 'staging', 'production', 'dev']);
  const fill = act(view, 'LOCAL', 'fill'); assert.equal(fill.args.envs, 'dev'); assert.deepEqual(fill.fields.map((f) => [f.id, f.type]), [['from-dev', 'picker'], ['value-dev', 'password']]);
  assert.deepEqual(fill.fields[0].options[1], { value: 'api|prod|LOCAL', label: 'LOCAL', path: ['api', 'prod'], hint: 'same key' }); assert.match(l.cells.key.sub, /where/); assert.equal(line(view, 'OPTION').facets.group, 'Can stay empty, without a value');
});

test('fill from another value, copy into the selection, a key that can stay empty', async () => {
  const corral = make(); await plugin.fill({ repo: 'api', scope: 'api', key: 'LOCAL', envs: 'dev', secret: '1', 'from-dev': 'api|prod|LOCAL', 'value-dev': 'ignored' }, corral);
  assert.deepEqual(corral.done.pop(), ['fill', [{ scope: 'api', key: 'LOCAL', env: 'dev', value: '', from: { scope: 'api', env: 'prod', key: 'LOCAL' }, secret: true }]]);
  await plugin.copy({ repo: 'api', ids: 'EMPTY,GOOD', source: 'shared|GOOD' }, corral); assert.deepEqual(corral.done.pop()[1].map((e) => `${e.scope} ${e.key} ${e.env}<-${e.from.key}`), ['api EMPTY staging<-GOOD', 'api EMPTY prod<-GOOD']);
  let r = await plugin.optional({ repo: 'api', scope: 'api', key: 'EMPTY', on: 'yes' }, corral); assert.equal(JSON.parse(corral.files[FILE]).repos.api.EMPTY.optional, true); assert.equal(r.view.notes[0], 'EMPTY: can stay empty');
  await plugin.optional({ repo: 'api', scope: 'api', key: 'EMPTY', on: 'no' }, corral); assert.equal('optional' in JSON.parse(corral.files[FILE]).repos.api.EMPTY, false);
});

test('complete the template: added with links, places asked, declared to fill; nothing removed, a second time nothing', async () => {
  const doc = '| Key | Scope | Environments | Kind |\n|---|---|---|---|\n| `VITE_SUPABASE_URL` | repo | dev, staging, prod | variable |\n| `CLOUDFLARE_API_TOKEN` | shared | staging, prod | **secret** |\n';
  const ci = 'x: "${{ secrets.GOOD || github.token }} ${{ vars.CORRAL_KEEP_VERSIONS }} ${{ vars.CORRAL_RUNS_ON }} ${{ vars.VITE_TURNSTILE_SITE_KEY }}"\n';
  const corral = make({ files: { '/w/site/ENVIRONMENT.md': doc, '/w/site/ci/ci.yml': ci } }), { view } = await plugin.scan({}, corral), t = JSON.parse(corral.files[FILE]);
  assert.deepEqual(Object.keys(t.repos.site), ['VITE_SUPABASE_URL', 'GOOD', 'VITE_TURNSTILE_SITE_KEY']); assert.match(t.shared.CLOUDFLARE_API_TOKEN.url, /dash\.cloudflare\.com/); assert.deepEqual(t.repos.api, TEMPLATE.repos.api);
  assert.deepEqual(corral.done.map((d) => d[0]), ['describe', 'declare']); assert.ok(corral.done[1][1].every((e) => !('value' in e) && e.key !== 'OPTION')); assert.match(view.notes[0], /^4 added to the template/);
  const before = corral.files[FILE]; await plugin.scan({}, corral); assert.equal(corral.files[FILE], before);
  const n = T.merge({ keep: { 'CORRAL_*': '' }, shared: { ORG_READ_TOKEN: { envs: ['prod'], secret: true, repos: ['app'] } }, repos: {} }, [{ key: 'CORRAL_X', repo: 'api' }, { key: 'ORG_READ_TOKEN', repo: 'site', ci: true }], ['prod']); assert.deepEqual(n, ['shared · ORG_READ_TOKEN']);
});

test('a line per key: what the template says, the state at each place, what waits first', async () => {
  const { view } = await plugin.check({ repo: 'api' }, make()), cells = (k) => ['goes', 'repository', 'staging', 'production'].map((c) => line(view, k).cells[c]?.text || '');
  assert.deepEqual(view.rows.map((r) => r.id), ['TWO', 'NEW', 'EMPTY', 'DEPLOY', 'OLD', 'PLAIN', 'GOOD', 'LOCAL', 'OPTION', 'CORRAL_RUNS_ON']);
  assert.deepEqual(cells('DEPLOY'), ['One per environment', 'to delete', 'in place', 'missing']); assert.deepEqual(cells('EMPTY').slice(2), ['in place', 'no value']); assert.deepEqual(cells('OPTION'), ['One value', 'optional', '', '']);
  assert.match(line(view, 'GOOD').cells.goes.sub, /value of prod.*dependabot: in place/); assert.match(line(view, 'CORRAL_RUNS_ON').cells.goes.sub, /machines/); assert.equal(line(view, 'OLD').cells.goes.text, 'Not in the template');
  assert.ok(!view.columns.some((c) => c.id === 'organization')); assert.ok(line(view, 'GOOD').actions.every((a) => a.command === 'place')); assert.deepEqual(line(view, 'CORRAL_RUNS_ON').actions.map((a) => a.command), ['keep']);
  assert.deepEqual(act(view, 'EMPTY', 'fill').fields.map((f) => [f.id, f.type]), [['from-prod', 'picker'], ['value-prod', 'password']]); assert.ok(!act(view, 'DEPLOY', 'place').fields[0].options.some((o) => o.value === 'organization')); assert.ok(act(view, 'GOOD', 'place').fields[0].options.some((o) => o.value === 'organization'));
});

test('bring to the template: everything, the ticked keys or one; rebuilding is a button of its own', async () => {
  const corral = make({ apply: { sent: [1, 2], removed: [1], failed: [{ key: 'A', level: 'repository', why: 'HTTP 403' }, { key: 'B', environment: 'staging', why: 'HTTP 403' }], fill: ['EMPTY'] } }), { view } = await plugin.check({ repo: 'api' }, corral);
  const after = await plugin.apply(top(view, 'Bring to the template').args, corral); await plugin.apply({ repo: 'api', ids: 'OLD,DEPLOY' }, corral); await plugin.apply(act(view, 'OLD', 'apply').args, corral); await plugin.reset(top(view, 'Rebuild everything').args, corral);
  assert.deepEqual(corral.calls.filter((c) => c.apply).map((c) => [c.keys, c.reset]), [[[], false], [['OLD', 'DEPLOY'], false], [['OLD'], false], [[], true]]);
  assert.equal(after.view.notes[0], '2 sent, 1 deleted, 2 refused'); assert.equal(corral.lines[0].text, 'Refused by the forge, HTTP 403: A (repository), B (staging)'); assert.match(corral.lines[1].text, /EMPTY/);
  // a word sent by a view is not a rebuild
  await plugin.apply({ repo: 'api', reset: 'yes' }, corral); assert.equal(corral.calls.filter((c) => c.apply).at(-1).reset, false);
  const no = make({ apply: { refused: true } }); assert.equal((await plugin.apply({ repo: 'api' }, no)).view.notes[0], 'nothing was changed');
});

test('the template changes from the table: a place, an exception, a key to keep', async () => {
  const corral = make({ keys: { api: [{ key: 'PLAIN', kind: 'variable', level: 'environment', environment: 'staging', value: 'v' }] } });
  await plugin.place({ repo: 'api', key: 'DEPLOY', place: 'environment', from: 'prod' }, corral); await plugin.place({ repo: 'api', key: 'TWO', place: 'repository', from: 'prod' }, corral);
  await plugin.keep({ repo: 'api', ids: 'OLD,DEPLOY' }, corral); await plugin.keep({ repo: 'api', key: 'CORRAL_RUNS_ON', on: 'no', rule: 'CORRAL_*' }, corral);
  await plugin.expect({ repo: 'api', key: 'PLAIN', place: 'environment' }, corral);
  assert.deepEqual(corral.done, [['place', 'api', 'DEPLOY', 'environment', ''], ['place', 'api', 'TWO', 'repository', 'prod'], ['keep', ['OLD'], { on: true }], ['keep', ['CORRAL_*'], { on: false }],
    ['expect', 'api', [{ key: 'PLAIN', secret: false, place: 'environment', envs: ['staging'] }]], ['fill', [{ scope: 'api', key: 'PLAIN', env: 'staging', secret: false, value: 'v' }]]]);
  assert.match(corral.lines[0].text, /In the template, not an exception: DEPLOY/);
  corral.done.length = 0; await plugin.fill({ repo: 'api', scope: 'api', key: 'EMPTY', envs: 'staging,prod', secret: '1', 'value-prod': ' x ' }, corral); assert.deepEqual(corral.done, [['fill', [{ scope: 'api', key: 'EMPTY', env: 'prod', value: 'x', secret: true }]]]);
});

test('no place in the template, a forge half read, out of reach, a Corral too old: said, and nothing can be changed', async () => {
  let v = (await plugin.check({ repo: 'site' }, make())).view; assert.match(v.empty, /does not say where/); assert.ok(top(v, 'Write the places')); assert.ok(!top(v, 'Bring to the template'));
  v = (await plugin.check({ repo: 'api' }, make({ check: { problems: ['environments: HTTP 403'] } }))).view; assert.ok(!top(v, 'Bring to the template') && !top(v, 'Rebuild everything')); assert.ok(v.rows.every((r) => !r.actions.length)); assert.match(v.problems[1], /403/);
  const off = make(); off.forge.check = async () => { throw new Error('offline'); }; v = (await plugin.check({ repo: 'api' }, off)).view; assert.match(v.problems[0], /offline/); assert.equal(v.rows.length, 0);
  const old = make(); delete old.forge.apply; await assert.rejects(plugin.check({}, old), /update the extension/);
  const slow = make(), shown = [], check = slow.forge.check; slow.show = async (x) => { shown.push(x); }; slow.forge.check = async (...a) => { await new Promise((r) => { setTimeout(r, 400); }); return check(...a); };
  await plugin.check({ repo: 'api' }, slow); assert.equal(shown[0].line, 'reading api');
});

test('undefined on purpose in the vault: counted as complete, said on its line, marked and taken back from here', async () => {
  const inventory = [INVENTORY[0], { scope: 'api', keys: [{ key: 'DEPLOY', envs: ['staging', 'prod'] }, { key: 'EMPTY', envs: ['staging'], none: ['prod'] }, { key: 'LOCAL', envs: ['prod'], none: ['dev'] }] }];
  const corral = make({ inventory }), marks = []; corral.vault.undefine = async (e, o) => { marks.push([e, o]); return { changed: e, kept: [] }; };
  // Corral gives no place to what is undefined: only the one that has a value comes back
  corral.forge.check = async () => ({ governed: true, kind: 'github', at: new Date().toISOString(), problems: [], rows: [row('EMPTY', 'environment', [cell('staging', 'ok')]), row('OPTION', 'repository', [cell('repository', 'empty')])] });
  let v = (await plugin.check({}, corral)).view; assert.deepEqual(['dev', 'prod'].map((c) => line(v, 'api').cells[c].text), ['complete', 'complete']); assert.match(line(v, 'api').cells.prod.sub, /1 undefined on purpose/);
  v = (await plugin.check({ repo: 'api' }, corral)).view; assert.equal(line(v, 'EMPTY').cells.production.text, 'undefined'); assert.equal(line(v, 'EMPTY').facets.group, 'In place'); assert.equal(line(v, 'LOCAL').cells.dev.text, 'undefined');
  assert.equal(act(v, 'EMPTY', 'fill'), undefined); assert.deepEqual(act(v, 'EMPTY', 'undefine').args, { repo: 'api', key: 'EMPTY', scope: 'api', envs: 'prod', on: 'no' });
  await plugin.undefine({ repo: 'api', scope: 'api', key: 'EMPTY', envs: 'prod', on: 'no' }, corral); assert.deepEqual(marks.pop()[1], { on: false });
  await plugin.undefine({ repo: 'api', ids: 'EMPTY,OPTION,DEPLOY' }, corral); let [entries, o] = marks.pop(); assert.equal(o.on, true); assert.deepEqual([...new Set(entries.map((e) => e.key))], ['OPTION'], 'neither a value nor a mark already there');
  await plugin.copy({ repo: 'api', ids: 'EMPTY', source: 'shared|GOOD' }, corral); assert.deepEqual(corral.done.pop()[1].map((e) => e.env), ['staging'], 'a mark is not a hole');
  const plain = make(); delete plain.vault.undefine; await assert.rejects(plugin.undefine({ repo: 'api', key: 'EMPTY', envs: 'prod' }, plain), /update the extension/);
});
