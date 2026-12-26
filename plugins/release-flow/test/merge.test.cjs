'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../merge.cjs');

/** A forge with one pull request per repository: { repo: { state, needsMerged } }; needsMerged: red until those are merged AND it is run again. */
function forge(prs) {
  const merged = [], ran = [];
  const node = (name, wave, deps) => ({ name, wave, deps, dependents: [], cloned: true, enabled: true });
  const ecosystem = { problems: [], isolated: [], waves: [['lib'], ['kit'], ['app']], nodes: [node('lib', 0, []), node('kit', 1, ['lib']), node('app', 2, ['kit'])] };
  const green = (r) => prs[r].state === 'green' || (prs[r].needs && ran.includes(r));
  const call = (repo, route, init = {}) => {
    const p = prs[repo];
    const pull = p && { number: 1, title: 'x', state: 'open', draft: !!p.draft, head: { sha: 'sha-' + repo, ref: 'b', repo: { full_name: 'o/' + repo } }, base: { repo: { full_name: 'o/' + repo } }, user: { login: 'me', type: 'User' }, merged: merged.includes(repo) };
    if (route.startsWith('/pulls?')) return p && !merged.includes(repo) ? [pull] : [];
    if (route === '/pulls/1') return pull;
    if (route.includes('/check-runs')) return { check_runs: [{ id: 1, name: 'verify', status: 'completed', conclusion: green(repo) ? 'success' : 'failure' }] };
    if (route.startsWith('/actions/runs?')) return { workflow_runs: [{ id: 7, workflow_id: 1, status: 'completed', conclusion: green(repo) ? 'success' : 'failure' }] };
    if (route.endsWith('/rerun-failed-jobs')) { assert.ok((p.needs || []).every((n) => merged.includes(n)), repo + ' is run again before what it needs is merged'); ran.push(repo); return {}; }
    if (route === '/pulls/1/merge') { assert.equal(init.body.merge_method, 'merge'); assert.equal(init.body.sha, 'sha-' + repo); merged.push(repo); return { merged: true }; }
    throw new Error(route);
  };
  return { corral: fakeCorral({ ecosystem, forge: { call } }), merged, ran };
}
const all = 'app#1,kit#1,lib#1';
const fast = { pause: 1, budget: 2000 };

test('merge: in the order of the dependencies, the red ones run again once what they need is merged', async () => {
  const f = forge({ lib: { state: 'green' }, kit: { state: 'red', needs: ['lib'] }, app: { state: 'red', needs: ['kit'] } });
  await plugin.merge({ ids: all }, f.corral, fast);
  assert.deepEqual(f.merged, ['lib', 'kit', 'app']);
  assert.deepEqual(f.ran, ['kit', 'app']);
});

test('merge: one that stays red is left open, with what needs it; nothing loops', async () => {
  const f = forge({ lib: { state: 'green' }, kit: { state: 'red' }, app: { state: 'green' } });
  f.corral.forge.call = ((call) => async (r, route, i) => (r === 'kit' && route.endsWith('/rerun-failed-jobs') ? {} : call(r, route, i)))(f.corral.forge.call);
  const { view } = await plugin.merge({ ids: all }, f.corral, fast);
  assert.deepEqual(f.merged, ['lib']);
  assert.match(view.problems[0], /kit#1 \(checks failed \(verify\)\)/);
  assert.ok(!view.problems[0].includes('app#1'));
});

test('merge: only what was chosen; a repository through one that has no pull request still waits', async () => {
  const f = forge({ lib: { state: 'green' }, app: { state: 'red', needs: ['lib'] } });
  await plugin.merge({ ids: 'app#1,lib#1' }, f.corral, fast);
  assert.deepEqual(f.merged, ['lib', 'app']);
  const g = forge({ lib: { state: 'green' }, app: { state: 'green' } });
  await plugin.merge({ ids: 'app#1' }, g.corral, fast);
  assert.deepEqual(g.merged, ['app']);
});

test('merge: a draft is never merged, and the table says what each one waits for', async () => {
  const f = forge({ lib: { state: 'green' }, kit: { state: 'green', draft: true }, app: { state: 'red' } });
  const { view } = await plugin.prs({}, f.corral);
  const row = (id) => view.rows.find((r) => r.id === id).cells;
  assert.equal(row('lib#1').order.text, 'first');
  assert.match(row('kit#1').order.text, /not merged here: draft/);
  assert.ok(view.actions.every((a) => a.command !== 'merge' || a.confirm || a.args?.resume));
  await plugin.merge({ ids: 'kit#1' }, f.corral, fast);
  assert.deepEqual(f.merged, []);
});
