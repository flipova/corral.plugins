'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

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
const make = (more = {}) => {
  const corral = fakeCorral({ fleet: ['site', 'api'].map((name) => ({ name, dir: `/w/${name}`, cloned: true, enabled: true })), forge: { check: { api: { governed: true, kind: 'github', label: 'GitHub', at: new Date().toISOString(), problems: [], rows: ROWS, org: { allowed: false }, ...more.check } }, keys: more.keys, apply: more.apply } });
  corral.done = []; corral.vault.environments = async () => ENVS;
  for (const k of ['place', 'keep', 'expect', 'describe']) corral.vault[k] = async (...a) => { corral.done.push([k, ...a]); return k === 'describe' ? { described: 3 } : more.no !== true; };
  corral.vault.fill = async (e) => { corral.done.push(['fill', e]); return { set: e, pending: [], kept: [] }; };
  return corral;
};
const line = (view, key) => view.rows.find((r) => r.id === key), act = (view, key, command) => line(view, key).actions.find((a) => a.command === command), top = (view, label) => view.actions.find((a) => a.label === label);

test('one repository, chosen in a list; the others are never read; the last one comes back', async () => {
  const corral = make(); let { view } = await plugin.check({}, corral);
  assert.equal(corral.calls.filter((c) => c.check).length, 0); assert.match(view.empty, /Choose a repository/); const list = view.actions.find((a) => a.inline); assert.deepEqual(list.fields[0].options.map((o) => o.value), ['', 'api', 'site']);
  ({ view } = await plugin.check({ repo: 'api' }, corral)); ({ view } = await plugin.check({}, corral)); assert.equal(view.repo, 'api');
  await plugin.check({ repo: 'api', fresh: 'yes' }, corral); assert.deepEqual(corral.calls.filter((c) => c.check).map((c) => [c.check, c.maxAge]), [['api', 600], ['api', 600], ['api', 0]]);
});

test('a line per key: what the template says, the state at each place, what waits first', async () => {
  const { view } = await plugin.check({ repo: 'api' }, make()), cells = (k) => ['goes', 'repository', 'staging', 'production'].map((c) => line(view, k).cells[c]?.text || '');
  assert.deepEqual(view.rows.map((r) => r.id), ['TWO', 'NEW', 'EMPTY', 'DEPLOY', 'OLD', 'PLAIN', 'GOOD', 'OPTION', 'CORRAL_RUNS_ON']);
  assert.deepEqual(cells('DEPLOY'), ['One per environment', 'to delete', 'in place', 'missing']); assert.deepEqual(cells('EMPTY').slice(2), ['in place', 'no value']); assert.deepEqual(cells('OPTION'), ['One value', 'optional', '', '']);
  assert.match(line(view, 'GOOD').cells.goes.sub, /value of prod.*dependabot: in place/); assert.match(line(view, 'CORRAL_RUNS_ON').cells.goes.sub, /machines/); assert.equal(line(view, 'OLD').cells.goes.text, 'Not in the template');
  assert.ok(!view.columns.some((c) => c.id === 'organization')); assert.ok(line(view, 'GOOD').actions.every((a) => a.command === 'place')); assert.deepEqual(line(view, 'CORRAL_RUNS_ON').actions.map((a) => a.command), ['keep']);
  assert.deepEqual(act(view, 'EMPTY', 'fill').fields.map((f) => [f.id, f.type]), [['value-prod', 'password']]); assert.ok(!act(view, 'DEPLOY', 'place').fields[0].options.some((o) => o.value === 'organization')); assert.ok(act(view, 'GOOD', 'place').fields[0].options.some((o) => o.value === 'organization'));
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
