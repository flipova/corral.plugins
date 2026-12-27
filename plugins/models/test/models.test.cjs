'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { fakeCorral } = require('../../../tools/fake-corral.cjs');
const plugin = require('../index.cjs');
const sheet = require('../sheet.cjs');

const SHEET = '# a sheet\nkind: generate\nmodel: volte\nversion: 1.0.0\nbase: Qwen/Qwen3-0.6B # small\n';
function bench({ keys = [], runs = [], kept = [], exec = {}, answers = {}, files = {} } = {}) {
  const c = fakeCorral({ fleet: [{ name: 'ml', dir: '/w/ml', cloned: true, enabled: true }, { name: 'app', dir: '/w/app', cloned: true, enabled: true }], files: { '/w/ml/ci/ci.yml': 'use: ci/lib/model-train', '/w/app/ci/ci.yml': 'kind: node', '/w/ml/configs/volte-1.0.yml': SHEET, '/w/ml/configs/notes.txt': 'x', ...files }, exec: { 'git branch --show-current': { stdout: 'main' }, ...exec }, answers,
    forge: { keys: { ml: keys.map((key) => ({ key, level: 'repository', kind: 'secret' })) }, call: (_r, route) => (route === '/' ? { default_branch: 'main' } : route.startsWith('/actions/runs') ? { workflow_runs: runs } : null) } });
  c.read = []; c.ci = async (r) => c.read.push(r) && ({ contract: { steps: r === 'ml' ? { train: { use: 'ci/lib/model-train', with: { sheets: 'configs/{model}.yml' } } } : {} } });
  c.shown = []; c.show = async (v) => { c.shown.push(structuredClone(v)); }; c.filled = []; c.updated = []; c.links = []; c.vault.fill = async (l) => { c.filled.push(...l); return { set: l.filter((e) => !kept.includes(e.key)), pending: [], kept: l.filter((e) => kept.includes(e.key)) }; }; c.vault.update = async (l) => { c.updated.push(...l); return { updated: l }; }; c.offerLink = async (url) => { c.links.push(url); };
  return c;
}
const all = ['HF_TOKEN', 'COLAB_CREDENTIALS'];

test('one line per sheet, the last training of each, the places that are ready', async () => {
  const c = bench({ keys: all, runs: [{ display_title: 'train · volte-1.0 · colab', status: 'completed', conclusion: 'success', html_url: 'https://x/2', created_at: '2026-12-27T10:00:00Z' }, { display_title: 'train · volte-1.0 · runner', status: 'completed', conclusion: 'failure' }, { display_title: 'workflow_dispatch · main', status: 'completed' }] });
  const { view } = await plugin.models({}, c); assert.equal(view.rows.length, 1);
  const { cells, actions, url } = view.rows[0]; assert.equal(cells.model.text, 'volte-1.0'); assert.equal(cells.base.text, 'Qwen/Qwen3-0.6B'); assert.equal(cells.version.text, '1.0.0'); assert.equal(cells.last.text, 'trained'); assert.match(cells.last.sub, /Colab/); assert.equal(url, 'https://x/2');
  assert.equal(actions[0].fields[0].value, 'colab', 'the best place that is connected comes first'); assert.match(actions[0].fields[0].options.find((o) => o.value === 'server').label, /to connect first/);
  assert.deepEqual(view.problems, []); const m = (await plugin.machines({ repo: 'ml' }, c)).view; assert.deepEqual(m.rows.map((r) => [r.id, r.actions[0]?.label]), [['runner', undefined], ['server', 'Connect'], ['colab', 'Reconnect'], ['kaggle', 'Connect']]);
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

test('the repositories that train are found at once, and the forge is not read again for each action', async () => {
  const c = bench({ keys: all }); let asked = 0; const keys = c.forge.keys; c.forge.keys = async (...a) => { asked++; return keys(...a); };
  await plugin.models({}, c); assert.deepEqual(c.read, ['ml'], 'only the repository whose pipeline names the training is read further');
  assert.equal(c.shown[0].rows.length, 1, 'the sheets are there before the forge answers'); assert.equal(c.shown[0].rows[0].cells.last, '…');
  await plugin.train({ repo: 'ml', model: 'volte-1.0', where: 'colab' }, c); await plugin.machines({ repo: 'ml' }, c); await plugin.models({}, c); assert.equal(asked, 1);
  await plugin['connect-kaggle']({ repo: 'ml', user: 'ana', token: 't' }, c); assert.equal(asked, 1); assert.equal((await plugin.machines({ repo: 'ml' }, c)).view.rows[3].actions[0].label, 'Reconnect');
  await plugin.models({ fresh: 'yes' }, c); assert.equal(asked, 2);
  // a forge that does not answer: the models stay, the reason is said
  c.forge.call = async () => { throw Error('HTTP 503'); }; const { view } = await plugin.models({}, c); assert.equal(view.rows.length, 1); assert.match(view.problems.join(), /trainings: HTTP 503/);
});

test('Colab: a field closed by a click elsewhere is offered again, with the same sign-in', async () => {
  const c = bench(); const given = ['', '', '4/code']; c.input = async () => given.shift(); c.asked = 0; c.confirm = async () => { c.asked++; return true; };
  c.exec = async (_p, args) => ({ code: 0, stderr: '', stdout: args.at(-1) === 'url' ? JSON.stringify({ url: 'https://accounts.google.com/x', state: 'v' }) : args.at(-1) === 'code' ? '{"type":"authorized_user"}' : '' });
  await plugin['connect-colab']({ repo: 'ml' }, c); assert.equal(c.asked, 2); assert.equal(c.links.length, 1); assert.equal(c.filled[0].key, 'COLAB_CREDENTIALS');
});

const FULL = '# Volte 1.0 : la fiche complète.\n# Le petit modèle.\n#\n#   la suite      flipova-ml new <nom> --from volte-1.0\nkind: generate\n\nmodel: volte\nversion: 1.0.0\n\nbase: Qwen/Qwen3-0.6B\nbase_revision: c1899\nbase_license: apache-2.0\n\nidentity: {}\n\nsources:\n  - name: PIAF\n    passages: 200\n  - name: SQuAD\n    passages: 2500\n\n# Agrandir.\ngrow:\n  # Nombre de couches\n  layers: 36\nlearning:\n  # Combien de fois\n  epochs: 2 # courant\n  learning_rate: 2.0e-4\n  modules: [a, b]\n';
const FAMILY = JSON.stringify({ models: { volte: { rank: 1, title: 'Volte', about: 'x', versions: { '1.0.0': { hub: 'flipova/volte-1.0', state: 'preview', date: '2026-12-27', measures: { usable: 0.9 } } } } } });
const lab = (o = {}) => { const c = bench({ keys: all, ...o, files: { '/w/ml/configs/volte-1.0.yml': FULL, '/w/ml/flipova_ml/family.json': o.family || FAMILY } }); c.list = async (dir) => (dir === '/w/ml' ? ['ci', 'configs', 'flipova_ml'] : Object.keys(c.files).filter((f) => f.startsWith(dir + '/'))); c.fetchJson = async (u) => { c.fetched = u; return { id: 'Qwen/Qwen3-1.7B', sha: 'abc', cardData: { license: 'apache-2.0' }, safetensors: { total: 2e9 } }; }; return c; };

test('a sheet is changed line by line: its comments, its order and its types stay', () => {
  const all = sheet.settings(FULL); assert.equal(all.find((s) => s.path === 'learning.epochs').help, 'Combien de fois'); assert.equal(sheet.valueOf(FULL, 'sources[1].passages'), '2500'); assert.equal(sheet.valueOf(FULL, 'learning.epochs'), '2');
  const next = sheet.change(FULL, { 'learning.epochs': '3', 'sources[1].passages': '9' }); assert.match(next, /  epochs: 3 # courant\n/); assert.match(next, /SQuAD\n    passages: 9\n/); assert.equal(next.split('\n').length, FULL.split('\n').length);
  for (const [values, why] of [[{ 'learning.epochs': 'deux' }, /number/], [{ 'learning.modules': 'a' }, /list/], [{ nope: '1' }, /not in this sheet/], [{ base: 'a\nversion: 9.0.0' }, /One line/]]) assert.throws(() => sheet.change(FULL, values), why);
  assert.equal(sheet.valueOf(sheet.change(FULL, { base: 'a: b # c' }), 'base'), 'a: b # c');
  assert.equal(sheet.change(FULL.replace(/\n/g, '\r\n'), { version: '1.0.1' }).includes('\r\nversion: 1.0.1\r\n'), true);
});

test('versions: a number for what changed, never one that exists, never a tag of the project', async () => {
  assert.deepEqual(['fix', 'settings', 'base'].map((k) => sheet.following('1.0.0', k, ['1.0.2', '1.3.0', '2.0.0'])), ['1.0.3', '1.4.0', '3.0.0']);
  const c = lab(); await plugin.version({ repo: 'ml', model: 'volte-1.0', kind: 'settings' }, c);
  const made = c.files['/w/ml/configs/volte-1.1.yml']; assert.match(made, /^# Volte 1\.1 :/); assert.match(made, /--from volte-1\.1/); assert.match(made, /\nversion: 1\.1\.0\n/); assert.equal(c.files['/w/ml/configs/volte-1.0.yml'], FULL, 'the first one is not touched');
  await plugin.version({ repo: 'ml', model: 'volte-1.0', kind: 'fix' }, c); assert.match(c.files['/w/ml/configs/volte-1.0.yml'], /version: 1\.0\.1/);
  await plugin.version({ repo: 'ml', model: 'volte-1.0', kind: 'base', base: 'Qwen/Qwen3-1.7B' }, c); assert.match(c.files['/w/ml/configs/volte-2.0.yml'], /base: Qwen\/Qwen3-1\.7B\nbase_revision: abc\n/);
  await assert.rejects(plugin.version({ repo: 'ml', model: 'volte-1.0', kind: 'fix', base: 'a/b' }, lab()), /another base/);
  assert.ok(!c.calls.some((x) => / tag |--tags/.test(x.line || '')));
});

test('a published version does not change, and is never published twice', async () => {
  await assert.rejects(plugin.set({ repo: 'ml', model: 'volte-1.0', path: 'learning.epochs', value: '3' }, lab()), /published/);
  await assert.rejects(plugin.train({ repo: 'ml', model: 'volte-1.0', publish: 'private' }, lab()), /never replaced/);
  const c = lab({ family: '{"models":{"volte":{"versions":{}}}}' }); await plugin.set({ repo: 'ml', model: 'volte-1.0', 'p:learning.epochs': '3', 'p:grow.layers': '36' }, c); assert.match(c.files['/w/ml/configs/volte-1.0.yml'], /epochs: 3 #/);
  const { view } = await plugin.versions({ repo: 'ml' }, lab()); assert.equal(view.rows[0].cells.usable, '90 %'); assert.equal(view.rows[0].url, 'https://huggingface.co/flipova/volte-1.0/tree/v1.0.0');
  const d = lab(); await plugin.state({ repo: 'ml', model: 'volte', version: '1.0.0', state: 'stable' }, d); assert.equal(JSON.parse(d.files['/w/ml/flipova_ml/family.json']).models.volte.versions['1.0.0'].state, 'stable');
});

test('a new model: its sheet, its base fixed to a revision, its name in the family', async () => {
  const c = lab(); const { view } = await plugin.new({ repo: 'ml', name: 'cabriole', about: 'Tous les jours.', from: 'volte-1.0', base: 'Qwen/Qwen3-1.7B' }, c);
  const text = c.files['/w/ml/configs/cabriole-1.0.yml']; assert.match(text, /^# Cabriole 1\.0 : la fiche complète\.\n# Tous les jours\.\n/); assert.equal(sheet.valueOf(text, 'base_revision'), 'abc'); assert.equal(sheet.valueOf(text, 'grow.layers'), '0'); assert.doesNotMatch(text, /volte/);
  assert.equal(JSON.parse(c.files['/w/ml/flipova_ml/family.json']).models.cabriole.rank, 2); assert.match(view.notes[0], /6 GB/); assert.equal(view.rows.length, 2);
  // a base that sees: a part of its exercises are pictures, and the family says so
  const d = lab(); d.files['/w/ml/configs/volte-1.0.yml'] = FULL + 'data:\n  pictures: 0\n'; d.fetchJson = async () => ({ id: 'Qwen/Qwen3-VL-2B-Instruct', sha: 'abc', pipeline_tag: 'image-text-to-text', cardData: { license: 'apache-2.0' } });
  await plugin.new({ repo: 'ml', name: 'cabriole', from: 'volte-1.0', base: 'Qwen/Qwen3-VL-2B-Instruct' }, d);
  assert.equal(sheet.valueOf(d.files['/w/ml/configs/cabriole-1.0.yml'], 'data.pictures'), '0.3'); assert.equal(JSON.parse(d.files['/w/ml/flipova_ml/family.json']).models.cabriole.sees, true);
  await assert.rejects(plugin.new({ repo: 'ml', name: 'Volte 2', from: 'volte-1.0', base: 'a/b' }, lab()), /lowercase/);
});

test('sent on a branch of its own, for real: only the sheets, whatever else is being changed; then trained from there', { skip: spawnSync('git', ['--version']).error }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-')), w = path.join(dir, 'ml'), env = { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@b.c', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@b.c', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...a) => execFileSync('git', a, { cwd: w, env, encoding: 'utf8', stdio: 'pipe' });
  try {
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', path.join(dir, 'origin')], { env }); execFileSync('git', ['clone', '-q', path.join(dir, 'origin'), w], { env, stdio: 'pipe' });
    for (const [f, t] of [['ci/ci.yml', 'use: ci/lib/model-train'], ['configs/volte-1.0.yml', FULL], ['flipova_ml/family.json', FAMILY], ['app.py', '1\n']]) { fs.mkdirSync(path.dirname(path.join(w, f)), { recursive: true }); fs.writeFileSync(path.join(w, f), t); }
    git('checkout', '-q', '-B', 'main'); git('add', '-A'); git('commit', '-qm', 'one'); git('push', '-q', '-u', 'origin', 'main'); git('remote', 'set-head', 'origin', 'main');
    const c = lab(); c.fleet = async () => [{ name: 'ml', dir: w, cloned: true, enabled: true }]; c.readFile = async (f) => fs.readFileSync(f, 'utf8'); c.list = async (d) => fs.readdirSync(d); c.writeFile = async (f, t) => { fs.writeFileSync(f, t); };
    c.exec = async (p, a, o) => { const r = spawnSync(p, a, { cwd: o.cwd, env, encoding: 'utf8' }); return { code: r.status, stdout: r.stdout, stderr: r.stderr }; };
    fs.writeFileSync(path.join(w, 'app.py'), '2\n'); fs.writeFileSync(path.join(w, 'draft.txt'), 'x');
    await plugin.version({ repo: 'ml', model: 'volte-1.0', kind: 'settings' }, c);
    await assert.rejects(plugin.train({ repo: 'ml', model: 'volte-1.1' }, c), /Send it first/);
    await plugin.models({ repo: 'ml' }, c); await plugin.send({ repo: 'ml' }, c);
    assert.equal(git('show', '--format=%s', '--name-only', 'origin/model/volte-1.1').trim(), 'chore(model): volte 1.1.0\n\nconfigs/volte-1.1.yml'); assert.match(git('status', '--porcelain'), /^ M app\.py\n\?\? draft\.txt\n$/);
    assert.match(c.links[0], /compare\/main\.\.\.model%2Fvolte-1\.1/);
    await plugin.train({ repo: 'ml', model: 'volte-1.1' }, c); assert.equal(c.calls.findLast((x) => x.body?.ref).body.ref, 'model/volte-1.1');
    await plugin.train({ repo: 'ml', model: 'volte-1.0' }, c); assert.equal(c.calls.findLast((x) => x.body?.ref).body.ref, 'main', 'a sheet that main has is trained from main');
    assert.equal(git('tag').trim(), '');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
