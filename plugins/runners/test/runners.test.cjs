'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

const base = (extra = {}) => fakeCorral({
  fleet: [{ name: 'app', dir: '/w/app', cloned: true, enabled: true }], env: { CORRAL_ORG: 'example' },
  exec: {
    'gh api -X GET orgs/example/actions/variables/CORRAL_RUNS_ON': { code: 1, stderr: 'HTTP 404' },
    'gh api -X GET repos/example/app/actions/variables/CORRAL_RUNS_ON': { code: 1, stderr: 'HTTP 404' },
    'gh api -X GET orgs/example/actions/runners': { stdout: JSON.stringify({ runners: [{ id: 1, name: 'box', status: 'online', busy: false, os: 'Linux', labels: [{ name: 'self-hosted' }, { name: 'corral' }] }] }) },
    'docker version': { code: 0, stdout: '27.0' },
    'gh api -X GET repos/example/site': { stdout: '{"visibility":"public"}' },
    ...extra,
  },
});

test('runners: the status shows the switch, the runners and this computer', async () => {
  const { view } = await plugin.status({}, base());
  assert.equal(view.rows[0].cells.state, 'hosted (GitHub, ubuntu-latest)');
  assert.equal(view.rows[1].cells.state, 'online, idle');
  assert.equal(view.actions[0].label, 'Use my runners');
  assert.match(plugin.describe(plugin.LOCAL), /your runners/);
});

test('runners: the organization switch is for private repositories only, and a public repository is refused', async () => {
  const corral = base();
  await plugin.use({ target: 'org', mode: 'local' }, corral);
  const set = corral.calls.find((c) => c.line.startsWith('gh variable set'));
  assert.match(set.line, /--org example --visibility private --body \["self-hosted","corral"\]/);
  await assert.rejects(plugin.use({ target: 'site', mode: 'local' }, corral), /public/);
  await plugin.use({ target: 'org', mode: 'hosted' }, corral);
  assert.ok(corral.calls.some((c) => c.line === 'gh variable delete CORRAL_RUNS_ON --org example'));
});

test('runners: from the pipelines of a repository, the switch of that repository is offered', async () => {
  const { view } = await plugin.status({ repo: 'app' }, base());
  assert.deepEqual(view.actions.slice(0, 2).map((a) => a.args), [{ target: 'app', mode: 'local' }, { target: 'app', mode: 'hosted' }]);
});
