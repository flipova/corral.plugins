'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

Object.assign(plugin.timing, { poll: 1, busy: 1, calm: 1 });
const node = (name, deps, wave) => ({ name, dir: `/w/${name}`, cloned: true, enabled: true, deps, dependents: [], wave });
const info = (latest, commits = 0, bump = '') => ({ latest, commits, bump, tags: [{ name: latest, series: true, onForge: true }] });
const card = (view, name) => view.nodes.find((n) => n.id === name);

/** a and b (b needs a) are release candidates with nothing since; c is stable with nothing new. */
function setup(release = {}) {
  const sent = [];
  const corral = fakeCorral({
    features: ['graph-live'],
    ecosystem: { problems: [], isolated: [], waves: [['a', 'c'], ['b']], nodes: [node('a', [], 0), node('c', [], 0), node('b', ['a'], 1)] },
    release: { a: info('v1.5.0-rc.1'), b: info('@o/b@2.0.0-rc.3'), c: info('v3.4.10'), ...release },
    forge: { call: (repo, route, init = {}) => {
      if (route.endsWith('/dispatches')) { sent.push([repo, init.body.inputs.release, init.body.inputs.channel]); return null; }
      if (route.includes('/runs?')) return { workflow_runs: [{ id: 1, status: 'completed', conclusion: 'success', event: 'workflow_dispatch', head_branch: 'v1.5.0', created_at: '9999', updated_at: '9999', html_url: 'https://f/1' }] };
      return null;
    } },
  });
  return { corral, sent };
}

test('promote: on latest, every release candidate becomes its stable version, in order, with no commit since', async () => {
  const { corral, sent } = setup();
  const { view } = await plugin.flow({ channel: 'latest' }, corral);
  assert.equal(card(view, 'a').sub, 'v1.5.0-rc.1 → v1.5.0 · promoted');
  assert.match(card(view, 'b').sub, /@o\/b@2\.0\.0-rc\.3 → @o\/b@2\.0\.0 · promoted/);
  assert.match(card(view, 'c').sub, /nothing new/);
  await plugin.run({ channel: 'latest', reviewed: '1' }, corral);
  assert.deepEqual(sent, [['a', 'next', 'latest'], ['b', 'next', 'latest']]);
});

test('promote: on the channel of the candidates nothing is left, and the stable versions are one click away', async () => {
  const { corral } = setup();
  const { view } = await plugin.flow({ channel: 'rc' }, corral);
  assert.match(card(view, 'a').sub, /nothing new/);
  assert.deepEqual([view.actions[0].label, view.actions[0].args], ['Release the stable versions (2)', { channel: 'latest', kind: 'advised' }]);
  assert.equal(view.actions.filter((a) => a.kind === 'primary').length, 1);
});

test('promote: a candidate that changed goes on with its number, or is promoted with its commits; an earlier channel opens a new version', async () => {
  const at = async (channel, kind) => card((await plugin.flow({ channel, ...(kind ? { kind } : {}) }, setup({ a: info('v1.5.0-rc.1', 2, 'minor') }).corral)).view, 'a').sub;
  assert.equal(await at('rc'), 'v1.5.0-rc.1 → v1.5.0-rc.2 · 2 commit(s)');
  assert.equal(await at('latest'), 'v1.5.0-rc.1 → v1.5.0 · 2 commit(s)');
  assert.equal(await at('alpha'), 'v1.5.0-rc.1 → v1.6.0-alpha.1 · 2 commit(s)');
  assert.equal(await at('latest', 'major'), 'v1.5.0-rc.1 → v2.0.0 · 2 commit(s)');
});
