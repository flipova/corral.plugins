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
    'gh api -X GET repos/example/site': { stdout: '{"visibility":"public","private":false}' },
    'gh api -X GET repos/example/app': { stdout: '{"visibility":"private","private":true}' },
    ...extra,
  },
});

test('runners: one row per repository, the private ones switched by default', async () => {
  const corral = base();
  corral.fleet = async () => [{ name: 'app', dir: '/w/app', cloned: true, enabled: true }, { name: 'site', dir: '/w/site', cloned: true, enabled: true }];
  const { view } = await plugin.status({}, corral);
  assert.deepEqual(view.rows.slice(0, 2).map((r) => [r.id, r.cells.state]), [['app', 'GitHub machines'], ['site', 'GitHub machines']]);
  assert.ok(view.rows[1].actions[0].confirm.includes('public'));
  await plugin.use({ scope: 'private', mode: 'local' }, corral);
  assert.deepEqual(corral.calls.filter((c) => c.line.startsWith('gh variable set')).map((c) => c.line), ['gh variable set CORRAL_RUNS_ON -R example/app --body ["self-hosted","corral"]']);
  await plugin.use({ scope: 'all', mode: 'local' }, corral);
  assert.ok(corral.calls.some((c) => c.line === 'gh variable set CORRAL_RUNS_ON -R example/site --body ["self-hosted","corral"]'));
  await plugin.use({ ids: 'site', mode: 'hosted' }, corral);
  assert.ok(corral.calls.some((c) => c.line === 'gh variable set CORRAL_RUNS_ON -R example/site --body "ubuntu-latest"'));
});

test('runners: from the pipelines of a repository, the table opens on it', async () => {
  const { view } = await plugin.status({ repo: 'app' }, base());
  assert.equal(view.repo, 'app');
  assert.equal(view.rows.find((r) => r.id === 'app').actions[0].args.ids, 'app');
});

test('runners: without the admin:org scope nor Docker, one click each', async () => {
  const corral = base({ 'gh api -X GET orgs/example/actions/runners': { code: 1, stderr: 'HTTP 403' }, 'docker version': { code: 1 }, 'gh auth status': { code: 0, stdout: 'github.com\n  ✓ Logged in to github.com account me\n  - Token scopes: \'gist\', \'read:org\', \'repo\'' } });
  const { view } = await plugin.status({}, corral);
  const labels = view.actions.map((a) => a.label);
  assert.ok(labels.includes('Authorize gh') && labels.includes('Install Docker'));
  assert.equal(view.rows.find((r) => r.id === 'system:gh').cells.state, 'missing the admin:org scope');
  await plugin.authorize({}, corral);
  assert.deepEqual(corral.calls.find((c) => c.terminal).lines, ['gh auth refresh -s admin:org']);
});
