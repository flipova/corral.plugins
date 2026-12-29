'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

const items = [{ id: 't1', name: 'pwsh', active: false }, { id: 't2', name: 'dev', active: true, running: 'npm run dev' }];

test('terminals: a tab per terminal, on the active one, and what can be done with it', async () => {
  const corral = fakeCorral({ fleet: [{ name: 'app', dir: '/w/app', cloned: true }, { name: 'far', dir: '/w/far', cloned: false }], terminals: items });
  const { view } = await plugin.open({}, corral);
  assert.deepEqual([view.kind, view.live, view.open, view.tabs.map((x) => x.label)], ['pages', 'terminals', 't2', ['pwsh', 'dev']]);
  assert.deepEqual(view.actions[0].fields[0].options.map((o) => o.label), ['The workspace', 'app']);
  assert.ok(view.actions.find((a) => a.command === 'close').confirm);
  assert.ok(!view.actions.some((a) => a.command === 'phones'), 'no phone was allowed');
});

test('terminals: typing, keys and closing go to the terminal of the tab', async () => {
  const corral = fakeCorral({ terminals: items, phones: 1 });
  await plugin.type({ terminal: 't1', text: 'git status' }, corral);
  await plugin.key({ terminal: 't2', key: 'ctrl-c' }, corral);
  const { view } = await plugin.new({ cwd: '/w/app' }, corral);
  assert.equal(view.open, 't3');
  await plugin.close({ terminal: 't1' }, corral);
  assert.deepEqual(corral.calls, [{ type: 't1', text: 'git status' }, { key: 't2', name: 'ctrl-c' }, { create: '/w/app' }, { close: 't1' }]);
  assert.match(view.actions.at(-1).label, /Phones \(1\)/);
});
