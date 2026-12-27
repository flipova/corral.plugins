'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');

const SHEET = '# a sheet\nkind: generate\nmodel: volte\nversion: 1.0.0\nbase: Qwen/Qwen3-0.6B # small\n';
function bench({ keys = [], runs = [], kept = [], exec = {}, answers = {} } = {}) {
  const c = fakeCorral({ fleet: [{ name: 'ml', dir: '/w/ml', cloned: true, enabled: true }, { name: 'app', dir: '/w/app', cloned: true, enabled: true }], files: { '/w/ml/configs/volte-1.0.yml': SHEET, '/w/ml/configs/notes.txt': 'x' }, exec, answers,
    forge: { keys: { ml: keys.map((key) => ({ key, level: 'repository', kind: 'secret' })) }, call: (_r, route) => (route === '/' ? { default_branch: 'main' } : route.startsWith('/actions/runs') ? { workflow_runs: runs } : null) } });
  c.ci = async (r) => ({ contract: { steps: r === 'ml' ? { train: { use: 'ci/lib/model-train', with: { sheets: 'configs/{model}.yml' } } } : {} } });
  c.filled = []; c.updated = []; c.links = []; c.vault.fill = async (l) => { c.filled.push(...l); return { set: l.filter((e) => !kept.includes(e.key)), pending: [], kept: l.filter((e) => kept.includes(e.key)) }; }; c.vault.update = async (l) => { c.updated.push(...l); return { updated: l }; }; c.offerLink = async (url) => { c.links.push(url); };
  return c;
}
const all = ['HF_TOKEN', 'COLAB_CREDENTIALS'];

test('one line per sheet, the last training of each, the places that are ready', async () => {
  const c = bench({ keys: all, runs: [{ display_title: 'train · volte-1.0 · colab', status: 'completed', conclusion: 'success', html_url: 'https://x/2', created_at: '2026-12-27T10:00:00Z' }, { display_title: 'train · volte-1.0 · runner', status: 'completed', conclusion: 'failure' }, { display_title: 'workflow_dispatch · main', status: 'completed' }] });
  const { view } = await plugin.models({}, c); assert.equal(view.rows.length, 1);
  const { cells, actions, url } = view.rows[0]; assert.equal(cells.model.text, 'volte-1.0'); assert.equal(cells.base, 'Qwen/Qwen3-0.6B'); assert.equal(cells.version, '1.0.0'); assert.equal(cells.last.text, 'trained'); assert.match(cells.last.sub, /Colab/); assert.equal(url, 'https://x/2');
  assert.equal(actions[0].fields[0].value, 'colab', 'the best place that is connected comes first'); assert.match(actions[0].fields[0].options.find((o) => o.value === 'server').label, /to connect first/);
  assert.deepEqual(view.problems, []); assert.ok(view.actions.some((a) => a.label === 'Reconnect Google Colab')); assert.ok(view.actions.some((a) => a.label === 'Connect a server'));
  assert.match((await plugin.models({ repo: 'ml' }, bench())).view.problems[0], /HF_TOKEN/); assert.equal((await plugin.models({ repo: 'app' }, bench())).view.rows.length, 0);
});

test('a training starts the pipeline with its choices, never on a place that is not connected', async () => {
  const c = bench({ keys: all }); await plugin.train({ repo: 'ml', model: 'volte-1.0', where: 'colab', publish: 'private', minutes: '90' }, c);
  const sent = c.calls.find((x) => x.forge === 'POST /actions/workflows/release.yml/dispatches'); assert.deepEqual(sent.body, { ref: 'main', inputs: { release: 'checks only', train: 'volte-1.0', where: 'colab', publish: 'private', minutes: '90' } });
  for (const [args, why] of [[{ where: 'server' }, /not connected/], [{ model: 'a b' }, /Choose a model/], [{ minutes: '1h' }, /whole number/], [{ where: 'moon' }, /Where/]]) await assert.rejects(plugin.train({ repo: 'ml', model: 'volte-1.0', ...args }, bench({ keys: all })), why);
  await assert.rejects(plugin.train({ repo: 'ml', model: 'volte-1.0', publish: 'public' }, bench({ keys: ['OTHER'] })), /HF_TOKEN/);
  const old = bench({ keys: all }); old.forge.call = async (_r, route) => { if (/dispatches/.test(route)) throw Error('HTTP 422 Unexpected inputs provided: ["train"]'); return null; };
  await assert.rejects(plugin.train({ repo: 'ml', model: 'volte-1.0' }, old), /Regenerate/);
});

test('Kaggle: the vault, then the forge; what was there is replaced', async () => {
  const c = bench({ kept: ['KAGGLE_API_TOKEN'] }); await plugin['connect-kaggle']({ repo: 'ml', user: 'ana', token: ' KGAT_1 ' }, c);
  assert.deepEqual(c.filled.map((e) => [e.key, e.value, e.secret, e.env, e.scope]), [['KAGGLE_USERNAME', 'ana', false, 'prod', 'ml'], ['KAGGLE_API_TOKEN', 'KGAT_1', true, 'prod', 'ml']]); assert.deepEqual(c.updated.map((e) => e.key), ['KAGGLE_API_TOKEN']);
  assert.deepEqual(c.calls.find((x) => x.publish).publish.keys, ['KAGGLE_USERNAME', 'KAGGLE_API_TOKEN']); assert.doesNotMatch(c.lines.map((l) => l.text).join(), /KGAT_1/);
});

test('a server: its fingerprint first, a key that works, one line in the vault', { skip: process.platform === 'win32' || spawnSync('ssh-keygen', ['-?']).error }, async () => {
  const real = (args) => { const r = spawnSync('ssh-keygen', args, { encoding: 'utf8' }); return { code: r.status, stdout: r.stdout, stderr: r.stderr }; };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'k-')); execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path.join(tmp, 'h')]); const proof = '192.0.2.10 ' + fs.readFileSync(path.join(tmp, 'h.pub'), 'utf8').split(' ').slice(0, 2).join(' '); fs.rmSync(tmp, { recursive: true });
  const make = (answer) => { const c = bench(), log = []; c.exec = async (program, args) => { log.push([program, ...args]); if (program === 'ssh-keygen') return real(args); if (program === 'ssh-keyscan') return { code: 0, stdout: `# 192.0.2.10:22\n${proof}\n`, stderr: '' }; assert.ok(fs.readFileSync(args[args.indexOf('-i') + 1], 'utf8').startsWith('-----BEGIN OPENSSH')); return answer; }; c.log = log; c.asked = []; c.confirm = async (m, d) => { c.asked.push(m + d); return true; }; return c; };
  const c = make({ code: 0, stdout: 'Linux x86_64\nNVIDIA RTX 3060, 12288 MiB\n', stderr: '' }); await plugin['connect-server']({ repo: 'ml', host: 'ml@192.0.2.10', port: '2222' }, c);
  assert.match(c.asked[0], /SHA256:/); assert.match(c.calls.find((x) => x.terminal).lines[0], /^ssh -p 2222 ml@192\.0\.2\.10 "mkdir -p ~\/\.ssh .*ssh-ed25519 \S+ corral-training/);
  const v = Object.fromEntries(c.filled.map((e) => [e.key, e])); assert.ok(v.TRAIN_SSH_KEY.secret && !/\n/.test(v.TRAIN_SSH_KEY.value)); assert.match(Buffer.from(v.TRAIN_SSH_KEY.value, 'base64').toString(), /^-----BEGIN OPENSSH[\s\S]*KEY-----\n$/); assert.equal(v.TRAIN_SSH_KNOWN_HOSTS.value, proof); assert.equal(v.TRAIN_SSH_PORT.value, '2222'); assert.ok(!v.TRAIN_SSH_HOST.secret);
  const at = c.log.find((l) => l[0] === 'ssh-keygen' && l.includes('-f')).at(-1); assert.ok(!fs.existsSync(path.dirname(at)), 'no key is left on the computer');
  const missing = make({ code: 0, stdout: 'Linux\nMISSING python3 and its venv module (python3-venv)\n', stderr: '' }); await assert.rejects(plugin['connect-server']({ repo: 'ml', host: 'ml@192.0.2.10' }, missing), /missing on the server/); assert.equal(missing.filled.length, 0);
  await assert.rejects(plugin['connect-server']({ repo: 'ml', host: 'ml@192.0.2.10' }, make({ code: 255, stdout: '', stderr: 'Permission denied (publickey)' })), /refuses the key: Permission/);
  await assert.rejects(plugin['connect-server']({ repo: 'ml', host: 'x -oProxyCommand=evil' }, make({})), /user@machine/);
});

test('Colab: the page of Google, the code hidden, the connection into the vault and nowhere else', async () => {
  const c = bench({ answers: { input: '4/code' } }); const log = [];
  c.exec = async (program, args, o = {}) => { log.push([program, ...args].join(' ')); const last = args.at(-1); return { code: 0, stderr: '', stdout: last === 'url' ? JSON.stringify({ url: 'https://accounts.google.com/x', state: 'v' }) : last === 'code' ? (assert.deepEqual(JSON.parse(o.input), { state: 'v', code: '4/code' }), JSON.stringify({ type: 'authorized_user', refresh_token: 'r' })) : '' }; };
  await plugin['connect-colab']({ repo: 'ml' }, c); assert.deepEqual(c.links, ['https://accounts.google.com/x']); assert.equal(c.filled[0].key, 'COLAB_CREDENTIALS'); assert.ok(c.filled[0].secret); assert.doesNotMatch(log.join() + c.lines.map((l) => l.text).join(), /4\/code|refresh/);
  const no = bench(); no.exec = async () => ({ code: 1, stdout: '', stderr: '' }); await assert.rejects(plugin['connect-colab']({ repo: 'ml' }, no), /Python 3\.10/);
});
