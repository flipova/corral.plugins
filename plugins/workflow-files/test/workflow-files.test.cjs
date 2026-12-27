'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.org', '-c', 'commit.gpgsign=false'];
const git = (cwd, args, input) => { const r = spawnSync('git', [...ID, ...args], { cwd, input, encoding: 'utf8' }); return { code: r.status, stdout: r.stdout, stderr: r.stderr }; };
const ok = (cwd, ...args) => { const r = git(cwd, args); assert.equal(r.code, 0, r.stderr); return r.stdout.trim(); };

/** A real repository and its origin, and a forge that registers workflows as GitHub does: listed while a run exists. */
function world(t, { kind = 'github', files, runs = [], more = [], answers = {}, refuse = '' }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const origin = path.join(root, 'origin.git'); const dir = path.join(root, 'app');
  ok(root, 'init', '-q', '--bare', '-b', 'main', origin); ok(root, 'init', '-q', '-b', 'main', dir);
  const write = (list) => { for (const [f, text] of Object.entries(list)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); } ok(dir, 'add', '-A'); };
  write({ 'README.md': 'x', 'src/été.txt': 'a', ...files }); ok(dir, 'commit', '-qm', 'one');
  ok(dir, 'remote', 'add', 'origin', origin); ok(dir, 'push', '-q', 'origin', 'main');
  for (const [branch, list] of more) { ok(dir, 'switch', '-qc', branch); write(list); ok(dir, 'commit', '-qm', branch); ok(dir, 'push', '-q', 'origin', branch); ok(dir, 'switch', '-q', 'main'); }
  const alive = runs.map((r, i) => ({ id: i + 1, status: 'completed', conclusion: 'success', created_at: '2026-12-01T00:00:00Z', workflow_id: r.wf, ...r }));
  const onMain = () => ok(origin, 'ls-tree', '-r', '--name-only', 'main').split('\n');
  const workflows = () => [...new Map([...onMain().filter((f) => f.startsWith('.github/workflows/')).map((f) => ({ path: f })), ...alive].map((r) => [r.path, r.path])).values()]
    .map((p) => ({ id: runs.find((r) => r.path === p)?.wf || 900 + p.length, name: path.basename(p), path: p, state: 'active' }));
  const corral = fakeCorral({ fleet: [{ name: 'app', dir, cloned: true, enabled: true }], answers, forge: { kind, label: kind, call: (repo, route, init) => {
    const [p, q] = route.split('?'); const page = Number(new URLSearchParams(q).get('page') || 1); const per = Number(new URLSearchParams(q).get('per_page') || 30);
    const slice = (l) => ({ total_count: l.length, workflow_runs: l.slice((page - 1) * per, page * per) });
    if (p === '/') return { default_branch: 'main' };
    if (init.method === 'DELETE') { if (refuse) throw new Error(refuse); const i = alive.findIndex((r) => `/actions/runs/${r.id}` === p); assert.ok(i >= 0); alive.splice(i, 1); return null; }
    if (p === '/actions/workflows') return { workflows: kind === 'github' ? workflows() : kind === 'gitlab' ? [{ id: 1, name: 'pipeline', path: '.gitlab-ci.yml', state: 'active' }] : [] };
    if (p === '/actions/runs') return slice(alive);
    const m = /^\/actions\/workflows\/(\d+)\/runs$/.exec(p);
    if (m) return slice(alive.filter((r) => String(r.wf) === m[1]));
    return null;
  } } });
  const said = [];
  corral.confirm = async (message, detail) => { said.push(`${message}\n${detail}`); return answers.confirm ?? true; };
  corral.offerLink = async (url) => { said.push(url); };
  const gh = [];
  corral.exec = async (program, args, o = {}) => (program === 'git' ? git(o.cwd, args, o.input) : (gh.push(args), answers.gh || { code: 127, stdout: '', stderr: '' }));
  return { corral, dir, origin, alive, said, gh, onMain };
}
const states = (r) => Object.fromEntries(r.view.rows.map((x) => [decodeURIComponent(x.id), x.cells.state.text]));
const GH = {
  files: { '.github/workflows/release.yml': '# corral-pipeline v4\non: push\n', '.github/workflows/ci.yml': 'jobs:\n  a:\n    uses: ./.github/workflows/shared.yml\n', '.github/workflows/shared.yml': '# uses: ./.github/workflows/ci.yml\non: workflow_call\n', '.gitlab-ci.yml': 'x: 1\n' },
  runs: [{ wf: 10, path: '.github/workflows/release.yml' }, { wf: 11, path: '.github/workflows/old.yml' }, { wf: 11, path: '.github/workflows/old.yml' }, { wf: 11, path: '.github/workflows/old.yml', status: 'in_progress' }, { wf: 12, path: '.github/workflows/lab.yml' }, { wf: 13, path: 'dynamic/dependabot/dependabot-updates' }, { wf: 14, path: '.github/workflows/ci.yml' }],
  more: [['feature', { '.github/workflows/lab.yml': 'on: push\n' }]],
};

test('files: in place, without file, on another branch, not read by this forge, run by the forge', async (t) => {
  const w = world(t, GH);
  const r = await plugin.files({ repo: 'app' }, w.corral);
  assert.deepEqual(states(r), { '.github/workflows/ci.yml': 'in place', '.github/workflows/release.yml': 'in place', '.github/workflows/shared.yml': 'in place', '.github/workflows/old.yml': 'file deleted', '.github/workflows/lab.yml': 'on another branch', '.gitlab-ci.yml': 'not read here', 'dynamic/dependabot/dependabot-updates': 'run by the forge' });
  const sub = (p) => r.view.rows.find((x) => x.id === encodeURIComponent(p)).cells.state.sub;
  assert.equal(sub('.github/workflows/shared.yml'), 'called by ci.yml');
  assert.equal(sub('.github/workflows/ci.yml'), '', 'a comment calls nothing');
  assert.match(sub('.github/workflows/release.yml'), /written by Corral/);
  assert.equal(sub('.github/workflows/lab.yml'), 'feature');
});

test('purge: a workflow without file leaves the list with its runs; one in progress stays, the others are not touched', async (t) => {
  const w = world(t, GH);
  await plugin.purge({ repo: 'app', scope: 'gone' }, w.corral);
  assert.deepEqual(w.alive.filter((r) => r.wf === 11).map((r) => r.status), ['in_progress']);
  assert.equal(w.alive.length, 5); assert.match(w.said[0], /2 runs to delete.*1 in progress kept/);
  w.alive.find((r) => r.wf === 11).status = 'completed';
  const r = await plugin.purge({ repo: 'app', scope: 'gone' }, w.corral);
  assert.ok(!('.github/workflows/old.yml' in states(r)));
});

test('nothing goes without the confirmation', async (t) => {
  const w = world(t, { ...GH, answers: { confirm: false } });
  await plugin.remove({ repo: 'app', ids: encodeURIComponent('.github/workflows/ci.yml'), how: 'direct', runs: 'delete' }, w.corral);
  await plugin.purge({ repo: 'app', scope: 'gone' }, w.corral);
  assert.equal(w.alive.length, 7); assert.ok(w.onMain().includes('.github/workflows/ci.yml')); assert.equal(w.said.length, 2);
});

test('remove on the default branch: only that file leaves, the working folder is not touched, its runs go after', async (t) => {
  const w = world(t, GH);
  fs.writeFileSync(path.join(w.dir, 'README.md'), 'being changed');
  const before = w.onMain();
  const r = await plugin.remove({ repo: 'app', ids: encodeURIComponent('.github/workflows/shared.yml') + ',' + encodeURIComponent('.github/workflows/release.yml'), how: 'direct', runs: 'delete' }, w.corral);
  assert.deepEqual(before.filter((f) => !w.onMain().includes(f)), ['.github/workflows/release.yml', '.github/workflows/shared.yml']);
  assert.equal(git(w.origin, ['show', '-s', '--format=%s', 'main']).stdout.trim(), 'ci: remove 2 workflow files');
  assert.match(w.said[0], /shared.yml is called by ci.yml/); assert.match(w.said[0], /ci\/ci.yml/);
  assert.equal(ok(w.dir, 'status', '--porcelain'), 'M README.md');
  assert.ok(!w.alive.some((x) => x.wf === 10)); assert.equal(w.alive.length, 6);
  assert.ok(!('.github/workflows/release.yml' in states(r)));
});

test('remove through a request: the default branch does not move; gh opens it, else the link is given', async (t) => {
  const url = 'https://github.com/flipova/app/pull/7';
  const w = world(t, { ...GH, answers: { gh: { code: 0, stdout: `${url}\n`, stderr: '' } } });
  const r = await plugin.remove({ repo: 'app', ids: encodeURIComponent('.github/workflows/ci.yml'), how: 'pr', runs: 'keep' }, w.corral);
  assert.ok(w.onMain().includes('.github/workflows/ci.yml')); assert.equal(w.alive.length, 7);
  const branch = w.gh[0][w.gh[0].indexOf('--head') + 1];
  assert.ok(!ok(w.origin, 'ls-tree', '-r', '--name-only', branch).includes('workflows/ci.yml'));
  assert.match(r.view.notes[0], /pull\/7/);
  const x = world(t, { ...GH, kind: 'gitea' });
  await plugin.remove({ repo: 'app', ids: encodeURIComponent('.github/workflows/ci.yml'), how: 'pr' }, x.corral);
  assert.match(x.said.at(-1), /compare\/main\.\.\.ci\/remove-workflows-/); assert.equal(x.gh.length, 0);
});

test('the runs stay when the push is refused; a folder left empty goes', async (t) => {
  const w = world(t, { files: { '.github/workflows/a.yml': 'on: push\n' }, runs: [{ wf: 1, path: '.github/workflows/a.yml' }] });
  const hook = path.join(w.origin, 'hooks/pre-receive');
  fs.writeFileSync(hook, '#!/bin/sh\necho protected branch >&2\nexit 1\n', { mode: 0o755 });
  const ask = { repo: 'app', ids: encodeURIComponent('.github/workflows/a.yml'), how: 'direct', runs: 'delete' };
  await assert.rejects(plugin.remove(ask, w.corral), /refused the push, nothing was deleted.*pull request/s);
  assert.equal(w.alive.length, 1);
  fs.rmSync(hook);
  await plugin.remove(ask, w.corral);
  assert.deepEqual(w.onMain().map((f) => f.split('/')[0].replace(/"/g, '')), ['README.md', 'src']); assert.equal(w.alive.length, 0);
});

test('Gitea and Forgejo read one folder; the runs are taken by file, on every page', async (t) => {
  const files = ['.github/workflows/a.yml', '.gitea/workflows/b.yml', '.forgejo/workflows/c.yml'];
  assert.deepEqual(['github', 'gitea', 'forgejo'].map((k) => plugin._test.readBy(k, files).join()), files);
  const runs = Array.from({ length: 250 }, (_, i) => ({ path: `${i % 5 ? 'b' : 'gone'}.yml@refs/heads/main` }));
  const w = world(t, { kind: 'forgejo', files: { '.forgejo/workflows/b.yml': 'on: push\n' }, runs });
  const r = await plugin.files({ repo: 'app' }, w.corral);
  assert.deepEqual(r.view.rows.map((x) => [decodeURIComponent(x.id), x.cells.state.text, x.cells.runs.text]), [['.forgejo/workflows/b.yml', 'in place', '200'], ['.forgejo/workflows/gone.yml', 'file deleted', '50']]);
  await plugin.purge({ repo: 'app', scope: 'gone' }, w.corral);
  assert.equal(w.alive.length, 200); assert.ok(w.alive.every((x) => x.path.startsWith('b.yml')));
});

test('GitLab: one pipeline and its includes', async (t) => {
  const w = world(t, { kind: 'gitlab', files: { '.gitlab-ci.yml': "include:\n  - local: '/.gitlab/ci/build.yml'\n", '.gitlab/ci/build.yml': 'x: 1\n', '.github/workflows/a.yml': 'on: push\n' }, runs: [{ name: 'pipeline' }, { name: 'pipeline' }] });
  const r = await plugin.files({ repo: 'app' }, w.corral);
  assert.deepEqual(states(r), { '.gitlab-ci.yml': 'in place', '.gitlab/ci/build.yml': 'in place', '.github/workflows/a.yml': 'not read here' });
  assert.equal(r.view.rows.find((x) => x.id === '.gitlab-ci.yml').cells.runs.text, '2');
  await plugin.purge({ repo: 'app', ids: '.gitlab-ci.yml' }, w.corral);
  assert.equal(w.alive.length, 0);
});

test('a token without the right stops at the first refusals, and says why', async (t) => {
  const w = world(t, { files: {}, runs: Array.from({ length: 60 }, () => ({ wf: 5, path: '.github/workflows/old.yml' })), refuse: 'GitHub returned HTTP 403' });
  const r = await plugin.purge({ repo: 'app', scope: 'gone' }, w.corral);
  assert.match(r.view.notes[0], /0 runs deleted, 60 left \(.*403/);
  assert.ok(w.corral.calls.filter((c) => /^DELETE/.test(c.forge)).length < 10);
});

test('Gitea and Forgejo: the folder that would be read next is said, and its runs are not those of a lost file', async (t) => {
  const w = world(t, { kind: 'gitea', files: { '.gitea/workflows/a.yml': 'on: push\n', '.github/workflows/gh.yml': 'on: push\n' }, runs: [{ path: 'gh.yml@refs/heads/x' }, { path: 'lab.yml@refs/heads/feature' }], more: [['feature', { '.github/workflows/lab.yml': 'on: push\n' }]] });
  assert.deepEqual(states(await plugin.files({ repo: 'app' }, w.corral)), { '.gitea/workflows/a.yml': 'in place', '.gitea/workflows/lab.yml': 'on another branch', '.github/workflows/gh.yml': 'not read here' });
  await assert.rejects(plugin.purge({ repo: 'app', scope: 'gone' }, w.corral), /Nothing left/);
  await plugin.remove({ repo: 'app', ids: encodeURIComponent('.gitea/workflows/a.yml'), how: 'direct' }, w.corral);
  assert.match(w.said[0], /will then read .github\/workflows and run gh.yml/);
  assert.equal(states(await plugin.files({ repo: 'app' }, w.corral))['.github/workflows/gh.yml'], 'in place');
});
