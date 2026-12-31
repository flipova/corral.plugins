'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

plugin.PAUSE = 1;
/** A forge that keeps the variables: written by gh variable set, read by gh api; `vars` is what it holds at the start. */
const withVars = (corral, vars = {}) => {
  const exec = corral.exec;
  corral.vars = vars;
  corral.exec = async (program, args = [], options) => {
    const line = [program, ...args].join(' '), r = await exec(program, args, options);
    const w = /^gh variable (set|delete) CORRAL_RUNS_ON -R example\/([\w-]+)/.exec(line);
    if (w && !r.code) { if (w[1] === 'set') vars[w[2]] = args.at(-1); else delete vars[w[2]]; }
    const g = /^gh api -X GET repos\/example\/([\w-]+)\/actions\/variables\/CORRAL_RUNS_ON$/.exec(line);
    return g && vars[g[1]] ? { code: 0, stdout: JSON.stringify({ value: vars[g[1]] }), stderr: '' } : r;
  };
  return corral;
};
const base = (extra = {}) => withVars(fakeCorral({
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
}));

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

test('runners: a group that blocks public repositories is said', async () => {
  const corral = base({
    'docker ps -a --filter label=corral.runner=1': { code: 0, stdout: 'corral-runner-abc123\trunning\n' },
    'gh api -X GET orgs/example/actions/runner-groups': { stdout: JSON.stringify({ runner_groups: [{ id: 1, name: 'Default', default: true, allows_public_repositories: false }] }) },
  });
  corral.fleet = async () => [{ name: 'site', dir: '/w/site', cloned: true, enabled: true }];
  await corral.storage.set('repos', { v: 2, list: [{ name: 'site', private: false, value: plugin.LOCAL }], at: new Date().toISOString() });
  const { view } = await plugin.status({}, corral);
  assert.equal(view.rows.find((r) => r.id === 'system:group').cells.state, 'public repositories not allowed');
});

test('runners: the number recommended follows the scarcer of processors and memory', () => {
  assert.equal(plugin.recommend({ cpus: 8, gb: 15.6 }).count, 4);
  assert.equal(plugin.recommend({ cpus: 4, gb: 7.7 }).count, 2);
  assert.deepEqual([plugin.recommend({ cpus: 16, gb: 7.7 }).count, plugin.recommend({ cpus: 16, gb: 7.7 }).limit], [2, 'memory']);
  assert.equal(plugin.recommend({ cpus: 1, gb: 1 }).count, 1);
  assert.equal(plugin.recommend({ cpus: 128, gb: 512 }).count, 16);
  assert.equal(plugin.recommend(undefined), null);
});

/** A computer of 8 processors and 16 GB whose Docker and organization keep what the plugin does to them. */
function computer({ containers = [], runners = [] } = {}) {
  const slots = new Map(containers.map(([n, count]) => [n, count]));
  let list = runners.map((r, i) => ({ id: i + 1, status: 'online', busy: false, os: 'Linux', labels: [{ name: 'self-hosted' }, { name: 'Linux' }, { name: 'corral' }], ...r }));
  const corral = base({
    'docker info --format {{.OSType}}': { stdout: 'linux' },
    'docker info --format {{.NCPU}}': { stdout: `8 ${16 * 1024 ** 3}\n` },
    'docker ps': () => ({ stdout: [...slots.keys()].map((n) => `${n}\trunning\n`).join('') }),
    'docker inspect': (l) => ({ stdout: `PATH=/bin\nCORRAL_COUNT=${slots.get(l.split(' ').at(-1))}\n` }),
    'docker run': (l) => { slots.set(/--name (\S+)/.exec(l)[1], 1); return {}; },
    'docker rm': (l) => { slots.delete(l.split(' ').at(-1)); return {}; },
    'gh api -X POST orgs/example/actions/runners/registration-token': { stdout: '{"token":"T"}' },
    'gh api -X GET orgs/example/actions/runners': () => ({ stdout: JSON.stringify({ runners: list }) }),
    'gh api -X DELETE orgs/example/actions/runners/': (l) => {
      const r = list.find((x) => x.id === Number(l.split('/').at(-1)));
      if (r.busy) return { code: 1, stderr: 'HTTP 422: Runner is currently running a job' };
      list = list.filter((x) => x !== r); return {};
    },
  });
  return { corral, slots, names: () => list.map((r) => r.name), lines: () => corral.calls.map((c) => c.line || '') };
}
const A = 'corral-runner-abc123';

test('runners: one busy runner, the recommended number is offered and added without touching it', async () => {
  const pc = computer({ containers: [[A, 1]], runners: [{ name: A, busy: true }] });
  await pc.corral.storage.set('name', A);
  const { view } = await plugin.status({}, pc.corral);
  assert.match(view.problems[0], /^Every runner is busy \(1\/1\).*can have 4/);
  assert.equal(view.rows.find((r) => r.id === 'system:parallel').cells.state, '1 of 4');
  const add = view.actions.find((x) => x.command === 'parallel');
  assert.deepEqual([add.label, add.args.count], ['Add runners (1 → 4)', '4']);
  await plugin.parallel(add.args, pc.corral);
  assert.deepEqual([...pc.slots.keys()], [A, `${A}.2`, `${A}.3`, `${A}.4`]);
  assert.ok(!pc.lines().some((l) => /^docker (stop|rm) /.test(l)), 'the busy runner is not touched');
  const volumes = pc.lines().filter((l) => l.startsWith('docker run')).map((l) => /-v (\S+):\/var\/lib\/docker/.exec(l)[1]);
  assert.equal(new Set(volumes).size, 3, 'a Docker daemon never shares its images folder');
  assert.ok(!volumes.includes('corral-runner-images'));
  assert.ok(!pc.lines().some((l) => /\bT\b/.test(l)), 'the token is never an argument');
});

test('runners: fewer runners, the last ones first and never one that has a job', async () => {
  const pc = computer({ containers: [[A, 1], [`${A}.2`, 1], [`${A}.3`, 1]], runners: [{ name: A }, { name: `${A}.2` }, { name: `${A}.3`, busy: true }] });
  await pc.corral.storage.set('name', A);
  await plugin.parallel({ count: '1' }, pc.corral);
  assert.deepEqual([...pc.slots.keys()], [`${A}.3`]);
  assert.deepEqual(pc.names(), [`${A}.3`]);
  assert.ok(!pc.lines().includes(`docker stop -t 30 ${A}.3`));
});

test('runners: an older container with several runners becomes one container per runner', async () => {
  const pc = computer({ containers: [[A, 3]], runners: [{ name: `${A}-1` }, { name: `${A}-2` }, { name: `${A}-3` }] });
  await pc.corral.storage.set('name', A);
  assert.ok((await plugin.status({}, pc.corral)).view.rows.some((r) => r.id === 'system:shared'));
  await plugin.container({}, pc.corral);
  assert.deepEqual([...pc.slots.entries()], [[A, 1], [`${A}.2`, 1], [`${A}.3`, 1], [`${A}.4`, 1]]);
  assert.deepEqual(pc.names(), [`${A}-1`], 'the registration of its first runner is kept');
});

test('runners: Update leaves a runner that has a job, and nothing changes without confirmation', async () => {
  const pc = computer({ containers: [[A, 1]], runners: [{ name: A, busy: true }] });
  await pc.corral.storage.set('name', A);
  await pc.corral.storage.set('parallel', 1);
  await plugin.container({}, pc.corral);
  assert.ok(!pc.lines().some((l) => /^docker (stop|rm|run) /.test(l)));
  pc.corral.confirm = async () => false;
  await plugin.parallel({ count: '3' }, pc.corral);
  assert.equal(pc.slots.size, 1);
  assert.equal(await pc.corral.storage.get('parallel'), 1);
});

test('runners: the starter repository is listed, and a pipeline refused by GitHub goes to your runners in one click', async () => {
  const runs = { stdout: JSON.stringify({ workflow_runs: [{ id: 7, conclusion: 'failure', display_title: 'pull_request' }] }) };
  const corral = base({
    'gh api -X GET repos/example/starter/actions/variables/CORRAL_RUNS_ON': { code: 1, stderr: 'HTTP 404' },
    'gh api -X GET repos/example/starter/actions/runs?per_page=1': runs,
    'gh api -X GET repos/example/starter/actions/runs/7/jobs': { stdout: JSON.stringify({ jobs: [{ conclusion: 'failure', runner_name: '', steps: [] }, { conclusion: 'skipped', steps: [] }] }) },
    // a pipeline that failed for real is not one GitHub refused
    'gh api -X GET repos/example/app/actions/runs?per_page=1': runs,
    'gh api -X GET repos/example/app/actions/runs/7/jobs': { stdout: JSON.stringify({ jobs: [{ conclusion: 'failure', runner_name: 'GitHub Actions 1', steps: [{ name: 'test' }] }] }) },
    'gh api -X GET repos/example/starter': { stdout: '{"private":true}' },
  });
  const env = corral.env;
  corral.env = async (k) => (k === 'CORRAL_STARTER_REPO' ? 'starter' : env(k));
  await corral.storage.set('repos', { list: [{ name: 'app', private: true, value: '' }], at: new Date().toISOString() }); // kept by an older version
  let { view } = await plugin.status({}, corral);
  assert.deepEqual(view.rows.slice(0, 2).map((r) => [r.id, r.tone]), [['starter', 'bad'], ['app', '']]);
  assert.match(view.problems[0], /^GitHub refused to start the last pipeline of starter:/);
  const one = view.actions[0];
  assert.deepEqual([one.command, one.args.ids], ['use', 'starter']);
  ({ view } = await plugin.use(one.args, corral));
  const lines = corral.calls.map((c) => c.line || '');
  assert.ok(lines.includes('gh variable set CORRAL_RUNS_ON -R example/starter --body ["self-hosted","linux","corral"]'));
  assert.ok(lines.includes('gh api -X POST repos/example/starter/actions/runs/7/rerun'));
  assert.equal(view.rows[0].cells.state, 'your runners'); assert.deepEqual(view.problems, []);
});

test('runners: a private repository created after the switch is read, named, and set in one click', async () => {
  const corral = base({ 'gh api -X GET repos/example/portal': { stdout: '{"private":true}' }, 'gh api -X GET repos/example/portal/actions/variables/CORRAL_RUNS_ON': { code: 1, stderr: 'HTTP 404' } });
  await plugin.use({ scope: 'private', mode: 'local' }, corral);
  const app = await corral.fleet();
  corral.fleet = async () => [...app, { name: 'portal', dir: '/w/portal', cloned: true, enabled: true }];
  let { view } = await plugin.status({}, corral);
  const row = () => view.rows.find((r) => r.id === 'portal');
  assert.deepEqual([row().tone, row().cells.state], ['bad', 'GitHub machines: CORRAL_RUNS_ON is missing']);
  assert.match(view.problems[0], /^CORRAL_RUNS_ON is missing on portal: this private repository runs on GitHub machines/);
  assert.deepEqual([view.actions[0].command, view.actions[0].args.ids], ['use', 'portal']);
  ({ view } = await plugin.use(view.actions[0].args, corral));
  assert.equal(corral.vars.portal, plugin.LOCAL);
  assert.equal(row().cells.state, 'your runners');
  assert.ok(!view.problems.some((p) => /missing/.test(p)));
});

test('runners: a variable removed on the forge is seen, at once from the repository, else after five minutes', async () => {
  const corral = base();
  await plugin.use({ scope: 'private', mode: 'local' }, corral);
  delete corral.vars.app;
  let { view } = await plugin.status({ repo: 'app' }, corral);
  assert.match(view.rows[0].cells.state, /missing/);
  await plugin.use({ ids: 'app', mode: 'local' }, corral); delete corral.vars.app;
  const kept = await corral.storage.get('repos');
  await corral.storage.set('repos', { ...kept, at: new Date(Date.now() - 6 * 60000).toISOString() });
  ({ view } = await plugin.status({}, corral));
  assert.match(view.rows[0].cells.state, /missing/);
});

test('runners: left to GitHub on purpose, a private repository without the variable is not a problem', async () => {
  const corral = base();
  assert.ok(!(await plugin.status({}, corral)).view.problems.some((p) => /missing/.test(p)));
  await plugin.use({ scope: 'private', mode: 'local' }, corral);
  await plugin.use({ scope: 'all', mode: 'inherit' }, corral);
  assert.ok(!(await plugin.status({}, corral)).view.problems.some((p) => /missing/.test(p)));
});

test('runners: what cannot be read is unknown, and what the forge does not hold is not said done', async () => {
  const no = { 'gh api -X GET repos/example/app/actions/variables/CORRAL_RUNS_ON': { code: 1, stderr: 'HTTP 403: Resource not accessible' } };
  const corral = base(no);
  const { view } = await plugin.status({}, corral);
  assert.deepEqual([view.rows[0].tone, view.rows[0].cells.state], ['warn', 'unknown']);
  const silent = fakeCorral({ fleet: [{ name: 'app', dir: '/w/app', cloned: true, enabled: true }], env: { CORRAL_ORG: 'example' }, exec: { 'gh api -X GET repos/example/app/actions/variables': { code: 1, stderr: 'HTTP 404' }, 'gh api -X GET repos/example/app': { stdout: '{"private":true}' } } });
  const said = []; silent.out = async (t) => { said.push(t); };
  await plugin.use({ ids: 'app', mode: 'local' }, silent);
  assert.ok(said.some((t) => t === 'not changed: app') && !said.some((t) => /your runners/.test(t)));
});

test('runners: without a name given by Corral, the starter repository is the one that holds repos.txt', async () => {
  const corral = base({
    'gh api -X GET orgs/example/repos': { stdout: JSON.stringify([{ name: 'app' }, { name: 'other' }, { name: 'home' }, { name: 'gone', archived: true }]) },
    'gh api -X GET repos/example/other/contents/repos.txt': { code: 1, stderr: 'HTTP 404' },
    'gh api -X GET repos/example/home/contents/repos.txt': { stdout: '{"sha":"a"}' },
    'gh api -X GET repos/example/home/actions/variables/CORRAL_RUNS_ON': { code: 1, stderr: 'HTTP 404' },
    'gh api -X GET repos/example/home': { stdout: '{"private":true}' },
  });
  const { view } = await plugin.status({}, corral);
  assert.deepEqual(view.rows.slice(0, 2).map((r) => r.id), ['home', 'app']);
});

test('runners: the Docker of a container starts over a docker.pid left by a shutdown, starts again when it stops, and its failure is said', { skip: process.platform === 'win32' }, () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corral-daemon-'));
  try {
    // dockerd as it behaves: refuses to start when docker.pid names a living process
    fs.writeFileSync(path.join(dir, 'dockerd'), '#!/bin/bash\n[ -n "$BROKEN" ] && { echo no storage; exit 1; }\nif [ -f "$DOCKER_RUN/docker.pid" ] && kill -0 "$(cat "$DOCKER_RUN/docker.pid")" 2>/dev/null; then echo "process with PID is still running"; exit 1; fi\necho $$ > "$DOCKER_RUN/docker.pid"; echo up >> "$DOCKER_RUN/starts"\ntrap "echo closed >> $DOCKER_RUN/starts; exit 0" TERM\nwhile :; do sleep 0.1; done\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'docker'), '#!/bin/bash\n[ -f "$DOCKER_RUN/docker.pid" ] && kill -0 "$(cat "$DOCKER_RUN/docker.pid")" 2>/dev/null && [ "$(cat "$DOCKER_RUN/docker.pid")" != "$OTHER" ]\n', { mode: 0o755 });
    const run = (script, env = {}) => spawnSync('bash', ['-c', `set -euo pipefail; export OTHER=$$; . "${path.join(__dirname, '..', 'docker', 'daemon.sh')}"; ${script}`], { encoding: 'utf8', timeout: 30000, env: { ...process.env, PATH: dir + ':' + process.env.PATH, DOCKERD: path.join(dir, 'dockerd'), DOCKER_RUN: dir, DOCKER_LOG: path.join(dir, 'log'), DOCKER_WAIT: '8', ...env } });
    const ok = run('echo $$ > "$DOCKER_RUN/docker.pid"; keep_docker; docker_ready; kill -9 "$(cat "$DOCKER_RUN/docker.pid")"; sleep 1; docker_ready; stop_docker');
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'starts'), 'utf8').trim().split('\n'), ['up', 'up', 'closed']);
    const ko = run('keep_docker; docker_ready || { stop_docker; exit 1; }', { BROKEN: '1', DOCKER_WAIT: '2' });
    assert.equal(ko.status, 1); assert.match(ko.stdout, /did not start[\s\S]*no storage/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('runners: a runner whose Docker does not answer is named, with Update', async () => {
  const exec = (code) => ({ 'docker ps': { stdout: 'corral-runner-1a\trunning\n' }, 'docker inspect': { stdout: 'CORRAL_COUNT=1\n' }, 'docker exec corral-runner-1a docker info': { code } });
  const row = async (code) => (await plugin.status({}, base(exec(code)))).view.rows.find((r) => r.id === 'system:docker-down');
  assert.match((await row(1)).cells.detail, /corral-runner-1a/); assert.equal((await row(1)).actions[0].command, 'container');
  assert.equal(await row(0), undefined);
});

test('runners: the activity says which repository each runner has, and the queue in order with the reason', async () => {
  const at = (min) => new Date(Date.now() - min * 60000).toISOString();
  const job = (id, status, min, extra = {}) => ({ id, name: 'verify', workflow_name: 'pipeline', status, created_at: at(min), started_at: at(min), labels: ['self-hosted', 'linux', 'corral'], html_url: `https://x/${id}`, ...extra });
  const runs = (...ids) => ({ stdout: JSON.stringify({ workflow_runs: ids.map((id) => ({ id, name: 'pipeline', display_title: 'feat: x', head_branch: 'main', created_at: at(9) })) }) });
  const labels = [{ name: 'self-hosted' }, { name: 'Linux' }, { name: 'corral' }];
  const corral = fakeCorral({ env: { CORRAL_ORG: 'example' }, exec: {
    'gh api -X GET orgs/example/actions/runners': { stdout: JSON.stringify({ runners: [{ id: 1, name: 'box', status: 'online', busy: true, os: 'Linux', labels }, { id: 2, name: 'old', status: 'offline', busy: false, os: 'Linux', labels }] }) },
    'gh api -X GET repos/example/app/actions/runs?status=in_progress': runs(10),
    'gh api -X GET repos/example/site/actions/runs?status=queued': runs(20),
    'gh api -X GET repos/example/app/actions/runs/10/jobs': { stdout: JSON.stringify({ jobs: [job(1, 'in_progress', 4, { runner_name: 'box' }), job(2, 'queued', 3), job(3, 'completed', 9)] }) },
    'gh api -X GET repos/example/site/actions/runs/20/jobs': { stdout: JSON.stringify({ jobs: [job(4, 'queued', 8), job(5, 'queued', 1, { labels: ['ubuntu-latest'] }), job(6, 'queued', 1, { labels: ['self-hosted', 'windows'] })] }) },
  } });
  corral.fleet = async () => ['app', 'site', 'new'].map((name) => ({ name, dir: '/w/' + name, cloned: true, enabled: true }));
  const { view } = await plugin.activity({}, corral);
  const of = (g) => view.rows.filter((r) => r.facets.group === g).map((r) => [r.cells.where.text, r.cells.repo]);
  assert.deepEqual(of('Your runners'), [['box', 'app'], ['old', '']]);
  assert.deepEqual(of('Waiting for your runners'), [['n° 1', 'site'], ['n° 2', 'app'], ['n° 3', 'site']]);
  assert.deepEqual(of('Waiting for GitHub machines'), [['ubuntu-latest', 'site']]);
  const sub = (id) => view.rows.find((r) => r.id === id).cells.where.sub;
  assert.equal(sub('job:4'), 'every runner is busy');
  assert.match(sub('job:6'), /no runner has the labels self-hosted, windows/);
  assert.match(view.rows[0].cells.pipeline.text, /pipeline · verify/);
  assert.equal(view.rows[0].cells.since, '4 min');
  assert.deepEqual([view.every, view.again.command], [120, 'activity']);
  assert.ok(view.actions.some((a) => a.navigation && a.command === 'status'));
});

test('runners: the queue shows without the right to list the runners', async () => {
  const { view } = await plugin.activity({}, base({ 'gh api -X GET orgs/example/actions/runners': { code: 1, stderr: 'HTTP 403' } }));
  assert.match(view.problems[0], /cannot be read/);
});

test('runners: a runner hangs the sign of its job in its log, and never fails the job', { skip: process.platform === 'win32' }, () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const docker = path.join(__dirname, '..', 'docker');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-'));
  const env = { PATH: process.env.PATH, RUNNER_WORKSPACE: path.join(dir, '_work', 'app'), GITHUB_REPOSITORY: 'example/app', GITHUB_WORKFLOW: 'pipeline', GITHUB_JOB: 'verify', GITHUB_REF_NAME: 'feat/x\u001b[31m', GITHUB_ACTOR: 'me', GITHUB_RUN_ID: '9', GITHUB_RUN_NUMBER: '3', GITHUB_SERVER_URL: 'https://github.com' };
  const run = (hook, e = env) => spawnSync('bash', ['-e', path.join(docker, hook)], { env: e, encoding: 'utf8' });
  assert.equal(run('job-started.sh').status, 0);
  let log = fs.readFileSync(path.join(dir, '.sign'), 'utf8');
  assert.match(log, /║  app\n║  pipeline · verify  \(#3\)/);
  assert.match(log, /https:\/\/github\.com\/example\/app\/actions\/runs\/9/);
  assert.ok(!log.includes('\u001b[31m'), 'the name of a branch cannot colour or clear the terminal');
  assert.deepEqual(fs.readFileSync(path.join(dir, '.job'), 'utf8').split('\t').slice(0, 3), ['app', 'pipeline', 'verify']);
  assert.equal(run('job-completed.sh').status, 0);
  log = fs.readFileSync(path.join(dir, '.sign'), 'utf8');
  assert.match(log, /app · pipeline · verify: finished after 0 min \d+ s, this runner is free/);
  assert.ok(!fs.existsSync(path.join(dir, '.job')));
  assert.equal(run('job-started.sh', { PATH: process.env.PATH, RUNNER_WORKSPACE: '/nowhere/_work/x' }).status, 0);
});

test('runners: a workflow that names a machine of GitHub itself is said, when the repository is on your runners', async () => {
  const corral = base({ 'gh api -X GET repos/example/app/actions/variables/CORRAL_RUNS_ON': { stdout: JSON.stringify({ value: '["self-hosted","linux","corral"]' }) } });
  const files = { 'preview.yml': 'jobs:\n  build:\n    runs-on: ubuntu-latest\n', 'release.yml': "jobs:\n  a:\n    runs-on: ${{ fromJSON(vars.CORRAL_RUNS_ON || '\"ubuntu-latest\"') }}\n" };
  corral.list = async (dir) => (/workflows$/.test(dir) ? Object.keys(files) : []);
  corral.readFile = async (f) => files[require('node:path').basename(f)] ?? '';
  const { view } = await plugin.status({}, corral);
  assert.match(view.problems[0], /app \(preview\.yml\)/);
  assert.ok(!view.problems[0].includes('release.yml'));
});

/* The runners as services: what is read and written on each system. */
const service = require('../service.cjs');
const on = (platform, exec, extra = {}) => { const c = base({ 'docker ps -a --filter label=corral.runner=1': { stdout: `${A}\texited\n` }, ...exec }); c.os = { platform, arch: 'x64', release: '6.1', ...extra }; return c; };
const linesOf = (c) => c.calls.map((x) => x.line || (x.lines || []).join('\n'));

test('service: Linux, Docker starts with the system, in a terminal that asks for the password', async () => {
  const c = on('linux', { 'docker info --format {{.OperatingSystem}}': { stdout: 'Ubuntu 24.04' }, 'systemctl is-enabled docker': { code: 1, stdout: 'disabled' }, 'systemctl --user is-enabled docker': { code: 1, stderr: 'not found' } });
  assert.deepEqual([(await service.stateOf(c)).on, (await service.stateOf(c)).when], [false, 'boot']);
  await plugin.service({ on: 'yes' }, c);
  assert.ok(linesOf(c).includes('sudo systemctl enable docker containerd'));
  // the one stopped by hand comes back, and Docker starts it again from now on
  assert.ok(linesOf(c).includes(`docker update --restart unless-stopped ${A}`) && linesOf(c).includes(`docker start ${A}`));
  const less = on('linux', { 'docker info --format {{.SecurityOptions}}': { stdout: '[name=seccomp name=rootless]' } });
  assert.match((await service.set(less, true)).terminal.join('\n'), /--user enable docker\nsudo loginctl enable-linger/);
});

test('service: Windows, with the session, and never over the setting of Docker Desktop', async () => {
  let run = '';
  const c = on('win32', {
    'docker info --format {{.OperatingSystem}}': { stdout: 'Docker Desktop' },
    'reg query': () => ({ stdout: run }), 'reg add': () => { run = '    Corral runners    REG_SZ    "x"'; return {}; }, 'reg delete': () => { run = ''; return {}; },
    'powershell': { stdout: 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe\r\n' },
  });
  await plugin.service({ on: 'yes' }, c);
  assert.ok(linesOf(c).some((l) => l.startsWith('reg add HKCU') && l.includes('"C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe"')));
  assert.deepEqual((({ on: o, when, by }) => ({ o, when, by }))(await service.stateOf(c)), { o: true, when: 'session', by: 'corral' });
  await plugin.service({ on: 'no' }, c);
  assert.equal((await service.stateOf(c)).on, false);
  run = '    Docker Desktop    REG_SZ    "x"';
  assert.match((await service.set(c, false)).failed, /its own settings/);
  // Corral inside WSL reaches the same registry
  assert.equal((await service.engineOf(on('linux', { 'docker info --format {{.OperatingSystem}}': { stdout: 'Docker Desktop' } }, { release: '5.15-microsoft-standard-WSL2' }))).kind, 'windows');
});

test('service: macOS, a launch agent for the Docker in use', async () => {
  const c = on('darwin', { 'docker context show': { stdout: 'colima\n' }, 'docker info': { stdout: 'Ubuntu 24.04' }, 'which colima': { stdout: '/opt/homebrew/bin/colima\n' } });
  assert.deepEqual([(await service.set(c, true)).done], [true]);
  const text = c.calls.find((x) => x.options?.input)?.options.input;
  assert.match(text, /<string>\/opt\/homebrew\/bin\/colima<\/string><string>start<\/string>/);
  assert.match(text, /<key>PATH<\/key><string>\/opt\/homebrew\/bin:/);
  await plugin.service({ on: 'no' }, c);
  assert.ok(linesOf(c).some((l) => /launchctl bootout .* rm -f/.test(l)));
});

test('service: a runner without a container becomes a unit; its Logs never start it twice', async () => {
  const c = on('linux', { 'systemctl is-enabled actions.runner.example.pc.service': { stdout: 'enabled' }, 'systemctl is-active actions.runner.example.pc.service': { stdout: 'active' } });
  await c.storage.set('installed', [{ name: 'pc', dir: "/w/it's/pc" }]);
  await plugin.service({ name: 'pc' }, c);
  const lines = linesOf(c).join('\n');
  assert.match(lines, /cd '\/w\/it'\\''s\/pc'/);
  assert.match(lines, /sudo \.\/svc\.sh install "\$USER" && sudo \.\/svc\.sh start/);
  const read = c.readFile;
  c.readFile = async (f) => (f.endsWith('.service') ? 'actions.runner.example.pc.service\n' : read(f));
  await plugin.start({ name: 'pc' }, c);
  const last = c.calls.at(-1).lines.join('\n');
  assert.match(last, /journalctl -u actions\.runner\.example\.pc\.service/);
  assert.doesNotMatch(last, /run\.sh/);
  // a file that says anything else is not run
  c.readFile = async () => 'x; rm -rf /';
  assert.equal((await service.unitOf(c, '/w')).unit, '');
});

test('service: the status says it, and offers it when it is off', async () => {
  const c = on('linux', { 'docker version': { stdout: '27' }, 'systemctl is-enabled docker': { code: 1, stdout: 'disabled' } });
  const { view } = await plugin.status({}, c);
  const row = view.rows.find((r) => r.id === 'system:boot');
  assert.deepEqual([row.cells.state, row.actions[0].label], ['no', 'Turn on']);
  assert.ok(view.actions.some((x) => x.command === 'service'));
});

/** A GitHub that keeps its queue: the oldest first, a run cancelled leaves it, a run started again goes to the end. */
function forgeQueue(runs, answers = {}) {
  const log = []; let clock = Date.now() - 3600000; const all = new Map();
  for (const [key, x = {}] of runs) all.set(key, { key, id: Number(key.split('/')[1]), repo: key.split('/')[0], status: 'queued', conclusion: null, at: (clock += 60000), attempt: 1, ...x });
  const api = (line) => {
    const pr = /repos\/example\/([\w-]+)\/pulls\?.*head=example%3A([^&]+)/.exec(line); if (pr) return { code: 0, stdout: JSON.stringify((answers.pulls || {})[decodeURIComponent(pr[2])] || []) };
    const m = /-X (GET|POST) repos\/example\/([\w-]+)\/actions\/runs(?:\/(\d+)(\/[\w-]+)?)?(?:\?(\S+))?$/.exec(line); if (!m) return { code: 0, stdout: '{"runners":[]}' };
    const [, method, repo, id, act, query] = m; const x = all.get(`${repo}/${id}`), as = (v) => ({ code: 0, stdout: JSON.stringify(v) });
    if (!id) return as({ workflow_runs: [...all.values()].filter((r) => r.repo === repo && r.status === /status=(\w+)/.exec(query)[1]).map((r) => ({ id: r.id, name: 'ci', created_at: new Date(r.born || Date.now()).toISOString(), run_attempt: r.attempt, head_branch: r.branch || '' })) });
    if (method === 'GET' && !act) return as({ status: x.status, conclusion: x.conclusion });
    if (act === '/jobs') return as({ jobs: x.jobs || [{ id: x.id * 10, name: 'verify', workflow_name: 'ci', status: x.status, created_at: new Date(x.at).toISOString(), labels: ['self-hosted', 'corral'] }] });
    log.push(act.slice(1) + ' ' + x.key); if (answers[act + x.key]) return { code: 1, stderr: answers[act + x.key] };
    if (act === '/cancel') Object.assign(x, { status: 'completed', conclusion: 'cancelled' }); else Object.assign(x, { status: 'queued', conclusion: null, at: (clock += 60000), attempt: x.attempt + 1 });
    return as({});
  };
  const corral = fakeCorral({ env: { CORRAL_ORG: 'example' }, exec: { 'gh api': api }, answers: { confirm: answers.confirm } });
  corral.fleet = async () => [...new Set([...all.values()].map((r) => r.repo))].map((name) => ({ name, dir: '/w/' + name, cloned: true, enabled: true }));
  return { corral, log, all, queue: () => [...all.values()].filter((r) => r.status === 'queued').sort((a, b) => a.at - b.at).map((r) => r.key) };
}

test('runners: the queue in the order chosen, by putting back only what must go after', async () => {
  plugin.PAUSE = 0;
  const f = forgeQueue([['app/1'], ['app/2'], ['site/3'], ['site/4']]);
  const before = (await plugin.activity({}, f.corral)).view; assert.deepEqual(before.reorder, { command: 'order', place: 'where' }); assert.deepEqual(before.rows.filter((r) => r.move).map((r) => r.move), ['app/1', 'app/2', 'site/3', 'site/4']);
  const { view } = await plugin.order({ order: 'app/1,site/4,app/2,site/3' }, f.corral);
  assert.deepEqual(f.queue(), ['app/1', 'site/4', 'app/2', 'site/3']); assert.deepEqual(view.rows.filter((r) => r.move).map((r) => r.move), f.queue());
  assert.ok(!f.log.some((x) => / (app\/1|site\/4)$/.test(x)), 'what is in its place is not touched'); assert.equal(await f.corral.storage.get('requeue'), null);
  f.log.length = 0; await plugin.order({ order: f.queue().join(',') }, f.corral); assert.deepEqual(f.log, [], 'the same order: nothing');
  await assert.rejects(plugin.order({ order: '../../x' }, f.corral), /repository\/run/);
});

test('runners: a pipeline that has started keeps its place, whatever is asked; nothing without a yes', async () => {
  plugin.PAUSE = 0; const job = (id, status) => ({ id, name: 'j' + id, workflow_name: 'ci', status, created_at: new Date(Date.now() - 3500000).toISOString(), labels: ['self-hosted', 'corral'] });
  const f = forgeQueue([['app/1', { status: 'in_progress', jobs: [job(1, 'in_progress'), job(2, 'queued')] }], ['app/2'], ['site/3', { attempt: 50 }], ['site/4']]);
  const rows = (await plugin.activity({}, f.corral)).view.rows.filter((r) => r.move); assert.deepEqual(rows.map((r) => !!r.held), [true, false, true, false]);
  await plugin.order({ order: 'site/4,app/2,site/3,app/1' }, f.corral); assert.deepEqual(f.log, ['cancel app/2', 'rerun-failed-jobs app/2']);
  const no = forgeQueue([['app/1'], ['app/2']], { confirm: false }); await plugin.order({ order: 'app/2,app/1' }, no.corral); assert.deepEqual(no.log, []);
});

test('runners: an order cut short is finished later, without running twice what ended by itself', async () => {
  const f = forgeQueue([['app/1', { status: 'completed', conclusion: 'cancelled' }], ['app/2', { status: 'completed', conclusion: 'success' }], ['app/3']]);
  const list = [{ run: 'app/1', name: 'one' }, { run: 'app/2', name: 'two' }];
  await f.corral.storage.set('requeue', { at: Date.now(), list }); await plugin.activity({}, f.corral); assert.deepEqual(f.log, [], 'another window is at it');
  await f.corral.storage.set('requeue', { at: Date.now() - 200000, list }); await plugin.activity({}, f.corral);
  assert.deepEqual(f.log, ['rerun-failed-jobs app/1']); assert.deepEqual(f.queue(), ['app/3', 'app/1']); assert.equal(await f.corral.storage.get('requeue'), null);
});

test('runners: a pipeline GitHub refuses to cancel stays; one it refuses to start again is said', async () => {
  plugin.PAUSE = 0; const f = forgeQueue([['app/1'], ['app/2'], ['app/3']], { '/cancelapp/1': 'HTTP 409', '/rerun-failed-jobsapp/2': 'HTTP 403', '/rerunapp/2': 'HTTP 403' });
  const { view } = await plugin.order({ order: 'app/3,app/1,app/2' }, f.corral); assert.deepEqual(f.queue(), ['app/1', 'app/3']); assert.match(view.problems[0], /not started again: app · ci/);
});

test('runners: the waiting pipelines of merged branches are marked and skipped, the others never', async () => {
  const day = 86400000, at = (d) => new Date(Date.now() - d * day).toISOString(), born = Date.now() - 2 * day, merged = { state: 'closed', merged_at: at(1) }; const job = (id, status) => ({ id, name: 'j' + id, workflow_name: 'ci', status, created_at: at(2), labels: ['self-hosted', 'corral'] });
  const make = () => forgeQueue([['app/1', { branch: 'feat/done', born }], ['app/2', { branch: 'feat/open', born }], ['app/3', { branch: 'develop', born }], ['app/4', { branch: 'feat/again', born: Date.now() - day / 2 }], ['app/5', { branch: 'feat/reopened', born }], ['app/6', { branch: 'next', born }], ['app/7', { branch: 'feat/begun', born, status: 'in_progress', jobs: [job(70, 'in_progress'), job(71, 'queued')] }], ['app/8', { branch: 'feat/dropped', born }]],
    { pulls: { 'feat/done': [merged], 'feat/open': [{ state: 'open' }], develop: [merged], 'feat/again': [merged], 'feat/reopened': [merged, { state: 'open' }], next: [{ ...merged, head: { repo: { default_branch: 'next' } } }], 'feat/begun': [merged], 'feat/dropped': [{ state: 'closed', merged_at: null }] } });
  const f = make(); const { view } = await plugin.activity({}, f.corral); const marked = view.rows.filter((r) => r.actions?.some((a) => a.command === 'skip')).map((r) => r.move).sort(); assert.deepEqual(marked, ['app/1', 'app/7']); assert.ok(view.actions.some((a) => /merged ones \(2\)/.test(a.label)));
  await plugin.skip({ run: 'app/2' }, f.corral); assert.deepEqual(f.log, [], 'not merged: refused, whatever is asked');
  await plugin.skip({ run: 'app/1' }, f.corral); assert.deepEqual(f.log, ['cancel app/1']); await plugin.skip({ run: 'all' }, f.corral); assert.deepEqual(f.log, ['cancel app/1', 'cancel app/7']);
  const g = make(); const on = (await plugin.skip({ auto: 'yes' }, g.corral)).view; assert.deepEqual(g.log, ['cancel app/1'], 'by itself, only what has not started'); assert.ok(!on.rows.some((r) => r.move === 'app/1')); assert.ok(on.notes.some((n) => /1 skipped/.test(n)));
  g.log.length = 0; await plugin.skip({ auto: 'no' }, g.corral); assert.deepEqual(g.log, []);
});
