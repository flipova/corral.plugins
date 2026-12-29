'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const R = require('../tools/lib/rules.cjs');
const { plugin, VIEWS } = require('../tools/lib/templates.cjs');
const { fakeCorral } = require('../tools/fake-corral.cjs');

const ROOT = path.resolve(__dirname, '..');

test('the rules are those of Corral: permissions, slots, manifest checks', () => {
  assert.deepEqual(Object.keys(R.PERMISSIONS), ['process', 'network', 'files', 'corral', 'connectors', 'vault', 'forge', 'secrets', 'accounts', 'organization', 'terminals']);
  assert.deepEqual(Object.keys(R.SLOTS), ['vault.publish', 'fleet', 'repo.tools', 'repo.ci', 'repo.runners', 'branches.commit', 'branches.ref', 'branches.drop', 'docs', 'releases', 'security', 'home']);
  assert.deepEqual(R.validate({ id: 'x', name: '', version: '1', main: '../a.js', permissions: ['root'], contributes: { commands: [], actions: [{ id: 'a', slot: 'nowhere', command: 'z' }] } }, 'y').length, 9);
});

test('every template writes a valid plugin whose own test passes', () => {
  for (const view of Object.keys(VIEWS)) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-'));
    const id = 'try-' + view;
    const files = plugin({ id, name: 'Try ' + view, description: 'A plugin written by the template ' + view + ' of the tools.', permissions: ['process'], slot: 'repo.tools', view });
    const pdir = path.join(dir, 'plugins', id);
    for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(pdir, f)), { recursive: true }); fs.writeFileSync(path.join(pdir, f), text); }
    assert.deepEqual(R.validate(JSON.parse(files['corral-plugin.json']), id), []);
    // the test of the template requires tools/fake-corral.cjs three folders up: give it one
    fs.mkdirSync(path.join(dir, 'tools'));
    fs.copyFileSync(path.join(ROOT, 'tools', 'fake-corral.cjs'), path.join(dir, 'tools', 'fake-corral.cjs'));
    execFileSync(process.execPath, ['--test', path.join(pdir, 'test', id + '.test.cjs')], { stdio: 'pipe' });
  }
});

test('integrity and catalog follow Corral: same files, same SHA-256; writing twice gives the same catalog', () => {
  const list = R.discover(ROOT);
  assert.ok(list.length >= 5);
  for (const p of list) assert.deepEqual(p.problems, [], p.id);
  const once = R.catalogOf(list, null, { now: '2026-01-01T00:00:00.000Z' });
  const twice = R.catalogOf(list, once, { now: '2027-01-01T00:00:00.000Z' });
  assert.equal(twice.updated, once.updated);
  assert.match(R.readmeBlock(once), /^<!-- corral:plugins -->\n\| Plugin \| Name \| Version \| Permissions \| What it does \|/);
});

test('the fake corral answers exec from its table and keeps the output', async () => {
  const corral = fakeCorral({ exec: { 'gh run list': { stdout: '[]' }, '/^git (log|show)/': { stdout: 'abc' } } });
  assert.equal((await corral.exec('gh', ['run', 'list'])).stdout, '[]');
  assert.equal((await corral.exec('git', ['show', 'x'])).stdout, 'abc');
  await corral.out('hello', 'ok');
  assert.deepEqual(corral.lines, [{ text: 'hello', tone: 'ok' }]);
});
