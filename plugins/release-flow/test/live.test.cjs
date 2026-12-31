'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

Object.assign(plugin.timing, { poll: 1, busy: 1, calm: 1 });
const node = (name, deps, wave) => ({ name, dir: `/w/${name}`, cloned: true, enabled: true, deps, dependents: [], wave });
const TAG = [{ name: 'v1.0.0', series: true, onForge: true }];
const info = (more = {}) => ({ latest: 'v1.0.0', commits: 1, bump: 'patch', tags: TAG, ...more });
const run = (more) => ({ id: 1, status: 'completed', conclusion: 'success', event: 'workflow_dispatch', head_branch: 'v1.0.1', created_at: '9999', updated_at: '9999', html_url: 'https://f/run/1', ...more });
const card = (view, name) => view.nodes.find((n) => n.id === name);

/** Two repositories, b needs a; `answers` gives, for each, what the forge says at each look (the last one stays). */
function setup(answers, more = {}) {
  const at = {}, dispatched = [], rerun = [];
  const corral = fakeCorral({
    features: ['graph-live'], ecosystem: { problems: [], isolated: [], waves: [['a'], ['b']], nodes: [node('a', [], 0), node('b', ['a'], 1)] },
    release: { a: info(), b: info(), ...more.release },
    forge: { call: (repo, route, init = {}) => {
      if (route.endsWith('/dispatches')) { dispatched.push(repo); return null; }
      if (route.endsWith('/rerun-failed-jobs')) { rerun.push(repo); return null; }
      if (route.includes('/runs?')) { const l = answers[repo] || [[]]; const k = at[repo] = (at[repo] ?? -1) + 1; return { workflow_runs: l[Math.min(k, l.length - 1)] }; }
      return null;
    } },
  });
  return { corral, dispatched, rerun };
}

test('live: the graph is shown while the run goes on, an approval is said, a check once delivered', async () => {
  const { corral, dispatched } = setup({ a: [[run({ status: 'in_progress', conclusion: null })], [run({ status: 'waiting', conclusion: null })], [run()]], b: [[run()]] });
  const { view } = await plugin.run({ reviewed: '1' }, corral);
  assert.deepEqual(dispatched, ['a', 'b']);
  const seen = corral.looks.map((v) => [card(v, 'a').state, card(v, 'b').state]);
  assert.deepEqual(seen.map((x) => x[0]).filter((x, i, l) => x !== l[i - 1]), ['wait', 'run', 'wait', 'ok'], 'queued, running, to approve, delivered');
  const asked = corral.looks.find((v) => card(v, 'a').sub.startsWith('to approve'));
  assert.match(asked.problems[0], /Waiting for your approval on the forge: a\./);
  assert.equal(card(asked, 'a').detail.url, 'https://f/run/1', 'the card opens the run that waits');
  assert.equal(corral.lines.filter((l) => /waits for your approval/.test(l.text)).length, 1, 'said once');
  assert.deepEqual(['a', 'b'].map((n) => [card(view, n).state, card(view, n).sub]), [['ok', 'released v1.0.1'], ['ok', 'released v1.0.1']]);
  assert.equal(await corral.storage.get('run'), null);
  assert.equal(view.next, undefined, 'nothing left to follow');
});

test('live: a view opened again reads the forge, not what it last showed, and only looks', async () => {
  const { corral, dispatched } = setup({ a: [[run()]] });
  await corral.storage.set('run', { id: 'x', names: ['a', 'b'], rows: {}, done: [], failed: [], versions: { a: 'v1.0.1' }, dispatched: { a: '2026' }, status: { a: { state: 'run' } }, beat: 1, channel: 'latest', kind: 'advised' });
  const { view } = await plugin.flow({}, corral);
  assert.equal(card(view, 'a').state, 'ok');
  assert.deepEqual(dispatched, [], 'b is released by Resume, never by looking');
  assert.equal(view.actions[0].label, 'Resume the run');
  // followed by a run that is alive in another window: no second one
  await corral.storage.set('run', { ...(await corral.storage.get('run')), beat: Date.now() });
  const again = await plugin.run({}, corral);
  assert.deepEqual(dispatched, []);
  assert.equal(again.view.next.command, 'watch');
});

test('live: Resume runs the failed jobs of a tag again, and releases a new version only when there are commits since', async () => {
  const state = () => ({ id: 'x', names: ['a', 'b'], rows: { b: { bump: 'patch', next: 'v1.0.1' } }, done: [], failed: ['a'], versions: { a: 'v1.0.1' }, dispatched: { a: '2026' }, status: {}, beat: 0, channel: 'latest', kind: 'advised' });
  const failed = run({ conclusion: 'failure', updated_at: '2026-01-01T00:00:00Z' });
  const same = setup({ a: [[failed], [failed], [run()]], b: [[run()]] }, { release: { a: info({ latest: 'v1.0.1', commits: 0, bump: '', tags: [{ name: 'v1.0.1', series: true, onForge: true }] }) } });
  await same.corral.storage.set('run', state());
  await plugin.run({}, same.corral);
  assert.deepEqual([same.rerun, same.dispatched], [['a'], ['b']]);
  const fixed = setup({ a: [[failed], [run({ head_branch: 'v1.0.2' })]], b: [[run()]] }, { release: { a: info({ latest: 'v1.0.1', commits: 2, tags: [{ name: 'v1.0.1', series: true, onForge: true }] }) } });
  await fixed.corral.storage.set('run', state());
  const { view } = await plugin.run({}, fixed.corral);
  assert.deepEqual([fixed.rerun, fixed.dispatched], [[], ['a', 'b']]);
  assert.equal(card(view, 'a').sub, 'released v1.0.2');
});

test('live: a pipeline that ends without a version is a failure, not an endless wait; a silent forge changes nothing', async () => {
  const row = { name: 'a' }, old = '2026-01-01T00:00:00Z';
  const says = (runs) => plugin.statusOf(setup({ a: [runs] }).corral, row, old);
  assert.match((await says([run({ head_branch: 'main', created_at: old, updated_at: old })])).why, /without a new version/);
  assert.match((await says([])).why, /no run started/);
  const silent = fakeCorral({ forge: { call: () => { throw new Error('offline'); } } });
  silent.forge.call = async () => { throw new Error('offline'); };
  assert.equal(await plugin.statusOf(silent, row, old), null);
});

test('live: a run forgotten while it goes on stops, and does not come back', async () => {
  const { corral } = setup({ a: [[run({ status: 'in_progress', conclusion: null })]] });
  let looks = 0;
  corral.show = async () => { if (++looks === 2) await corral.storage.set('run', null); };
  await plugin.run({ reviewed: '1' }, corral);
  assert.equal(await corral.storage.get('run'), null);
  assert.ok(corral.lines.some((l) => /was forgotten/.test(l.text)));
});
