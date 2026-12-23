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
    'gh api -X GET orgs/example/actions/runners': { stdout: JSON.stringify({ runners: [{ id: 1, name: 'box', status: 'online', busy: false, os: 'Linux', labels: [{ name: 'self-hosted' }, { name: 'Linux' }, { name: 'corral' }] }] }) },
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
  assert.deepEqual(corral.calls.filter((c) => c.line.startsWith('gh variable set')).map((c) => c.line), ['gh variable set CORRAL_RUNS_ON -R example/app --body ["self-hosted","linux","corral"]']);
  await plugin.use({ scope: 'all', mode: 'local' }, corral);
  assert.ok(corral.calls.some((c) => c.line === 'gh variable set CORRAL_RUNS_ON -R example/site --body ["self-hosted","linux","corral"]'));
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

test('runners: the repositories are read once, then kept until asked again', async () => {
  const corral = base();
  await plugin.status({}, corral);
  const reads = () => corral.calls.filter((c) => /repos\/example\/app(\/actions\/variables)?$/.test(c.line || '')).length;
  const first = reads();
  const again = await plugin.status({}, corral);
  assert.equal(reads(), first);
  assert.match(again.view.notes[2], /repositories read/);
  await plugin.status({ fresh: 'yes' }, corral);
  assert.ok(reads() > first);
});

test('runners: a runner of this computer starts in a floating window', async () => {
  const corral = base();
  await corral.storage.set('installed', [{ name: 'box', dir: '/w/.runners/box' }]);
  const { view } = await plugin.status({}, corral);
  const row = view.rows.find((r) => r.id === 'runner:1');
  assert.equal(row.actions[0].label, 'Logs');
  await plugin.start({ name: 'box' }, corral);
  const t = corral.calls.find((c) => c.terminal);
  assert.ok(t.lines[1] === './run.sh' || t.lines[1] === '.\\run.cmd');
});

test('runners: a Windows runner is not a target of the pipelines and can be removed', async () => {
  const corral = base({ 'gh api -X GET orgs/example/actions/runners': { stdout: JSON.stringify({ runners: [{ id: 9, name: 'win', status: 'online', busy: false, os: 'Windows', labels: [{ name: 'self-hosted' }, { name: 'Windows' }, { name: 'corral' }] }] }) } });
  const { view } = await plugin.status({}, corral);
  const row = view.rows.find((r) => r.id === 'runner:9');
  assert.match(row.cells.detail, /not Linux/);
  assert.equal(row.actions[0].command, 'remove');
  assert.match(view.notes[0], /^0 runner/);
});

test('runners: the tools of the image, suggested by the fleet', async () => {
  const corral = base();
  corral.list = async (dir) => (dir === '/w/app' ? ['package.json', 'go.mod'] : []);
  corral.readFile = async () => '{"devDependencies":{"@playwright/test":"1"}}';
  let { view } = await plugin.tools({}, corral);
  assert.equal(view.rows.find((r) => r.id === 'go').cells.state, 'needed, not in the image');
  assert.equal(view.rows.find((r) => r.id === 'playwright').cells.repos, 'app');
  ({ view } = await plugin.toolset({ id: 'go,playwright', on: 'yes' }, corral));
  assert.equal(view.rows.find((r) => r.id === 'go').cells.state, 'in the image');
  ({ view } = await plugin.apt({ apt: 'ffmpeg $(x) sqlite3 a;b' }, corral));
  assert.match(view.notes[1], /apt: ffmpeg sqlite3/);
});

test('runners: a name drawn once and kept; an install replaces the older containers', async () => {
  const corral = base({
    'docker info': { code: 0, stdout: 'linux' },
    'docker ps -a --filter label=corral.runner=1': { code: 0, stdout: 'corral-linux-pcelvet2\trunning\n' },
    'gh api -X POST orgs/example/actions/runners/registration-token': { stdout: '{"token":"T"}' },
  });
  await plugin.container({}, corral);
  const name = await corral.storage.get('name');
  assert.match(name, /^corral-runner-[0-9a-f]{6}$/);
  const lines = corral.calls.map((c) => c.line || '');
  assert.ok(lines.includes('docker rm -f corral-linux-pcelvet2'));
  assert.ok(lines.includes('docker volume rm corral-linux-pcelvet2-runner'));
  assert.ok(lines.some((l) => l.startsWith(`docker run -d --name ${name} `) && l.includes('-v corral-runner-images:/var/lib/docker')));
  await plugin.container({}, corral);
  assert.equal(await corral.storage.get('name'), name);
});

test('runners: several jobs side by side, and a group that blocks public repositories is said', async () => {
  const corral = base({
    'docker ps -a --filter label=corral.runner=1': { code: 0, stdout: 'corral-runner-abc123\trunning\n' },
    'gh api -X GET orgs/example/actions/runner-groups': { stdout: JSON.stringify({ runner_groups: [{ id: 1, name: 'Default', default: true, allows_public_repositories: false }] }) },
  });
  corral.fleet = async () => [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }];
  await corral.storage.set('repos', { list: [{ name: 'site', private: false, value: plugin.LOCAL }], at: new Date().toISOString() });
  const { view } = await plugin.status({}, corral);
  assert.equal(view.rows.find((r) => r.id === 'system:group').cells.state, 'public repositories not allowed');
  assert.equal(view.rows.find((r) => r.id === 'system:parallel').cells.state, '3');
  await plugin.parallel({ count: '6' }, corral);
  assert.equal(await corral.storage.get('parallel'), 6);
});
