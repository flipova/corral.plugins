'use strict';
/**
 * The models a repository trains (step `train` of ci/ci.yml, ci/lib/model-train): one line per sheet, a button to train
 * it where you want (a runner, a server of yours, Google Colab, Kaggle), and one button per place to connect it once.
 * The connections go into the vault, then to the forge, through Corral, which asks each time; nothing is kept here.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const COLAB = '0.8.1';
const PLACES = {
  runner: { label: 'the runner of the pipelines', needs: [] },
  server: { label: 'your server', needs: ['TRAIN_SSH_HOST', 'TRAIN_SSH_KEY', 'TRAIN_SSH_KNOWN_HOSTS'], connect: 'connect-server' },
  colab: { label: 'Google Colab', needs: ['COLAB_CREDENTIALS'], connect: 'connect-colab' },
  kaggle: { label: 'Kaggle', needs: ['KAGGLE_USERNAME', 'KAGGLE_API_TOKEN'], connect: 'connect-kaggle' },
};
const PLAIN = new Set(['TRAIN_SSH_HOST', 'TRAIN_SSH_PORT', 'TRAIN_SSH_KNOWN_HOSTS', 'KAGGLE_USERNAME']);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

/** The repositories that train models: those whose contract has the step, with the names of their sheets. */
async function trained(corral, only) {
  const out = [];
  for (const r of (await corral.fleet()).filter((x) => x.cloned && x.enabled !== false && (!only || x.name === only))) {
    const step = (await corral.ci(r.name).catch(() => null))?.contract?.steps?.train;
    if (!step || step.skip !== undefined) continue;
    const pattern = String(step.with?.sheets || 'configs/{model}.yml');
    const [folder, file] = [path.posix.dirname(pattern), path.posix.basename(pattern)];
    const [before, after] = file.split('{model}');
    const names = (await corral.list(path.join(r.dir, folder)).catch(() => [])).map((x) => String(x).split(/[\\/]/).pop())
      .filter((x) => after !== undefined && x.startsWith(before) && x.endsWith(after)).map((x) => x.slice(before.length, x.length - after.length)).filter((x) => NAME.test(x)).sort();
    out.push({ ...r, folder, file, models: names });
  }
  return out;
}

/** The first value of a key of a sheet, without reading all of YAML: a line at the start of the file. */
const first = (text, key) => new RegExp(`^${key}:[ \\t]*["']?([^"'#\\n]+?)["']?[ \\t]*(?:#.*)?$`, 'm').exec(text)?.[1] || '';

/** Which places are connected, from the names on the forge (or in the vault when the forge does not answer). */
async function connected(corral, repo) {
  const keys = new Set(((await corral.forge.keys(repo).catch(() => null))?.keys || []).map((k) => k.key));
  return { keys, ready: Object.fromEntries(Object.entries(PLACES).map(([id, p]) => [id, p.needs.every((k) => keys.has(k))])), hub: keys.has('HF_TOKEN') };
}

const STATE = { success: ['trained', 'ok'], failure: ['failed', 'bad'], cancelled: ['cancelled', 'warn'], timed_out: ['out of time', 'bad'] };
/** The last training of each model, read in the names of the runs: « train · volte-1.0 · colab ». */
async function runsOf(corral, repo) {
  const list = (await corral.forge.call(repo, '/actions/runs?event=workflow_dispatch&per_page=50').catch(() => null))?.workflow_runs || [];
  const last = {};
  for (const r of list) {
    const m = /^train · (\S+) · (\w+)/.exec(r.display_title || r.name || '');
    if (m && !last[m[1]]) last[m[1]] = { where: m[2], url: r.html_url, date: (r.created_at || '').slice(0, 10), state: r.status === 'completed' ? STATE[r.conclusion] || [r.conclusion || 'ended', 'info'] : ['training…', 'info'] };
  }
  return last;
}

/** Into the vault (what is there is replaced after a question), then to the forge: both ask, both by Corral. */
async function keep(corral, repo, values, purpose) {
  const entries = Object.entries(values).filter(([, v]) => v).map(([key, value]) => ({ scope: repo, key, env: 'prod', value, secret: !PLAIN.has(key) }));
  const r = await corral.vault.fill(entries);
  const kept = new Set((r.kept || []).map((k) => k.key));
  if (kept.size) await corral.vault.update(entries.filter((e) => kept.has(e.key)));
  const sent = await corral.forge.publish(repo, 'prod', entries.map((e) => e.key), purpose);
  for (const f of sent.failed || []) await corral.out(`${f.key}: ${f.why}`, 'bad');
  if ((sent.sent || []).length === entries.length) await corral.out(`${purpose}: connected`, 'ok');
  return module.exports.models({ repo }, corral);
}

/** A folder for a key or a tool, removed whatever happens. */
async function scratch(work) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corral-models-'));
  try { return await work(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const need = (repo) => { if (!repo) throw new Error('Choose the repository of the models.'); };

module.exports = {
  trained, first,

  /** The models: their base, their last training, and what to do next. */
  async models({ repo = '' } = {}, corral) {
    const repos = await trained(corral, repo);
    const rows = [], problems = [];
    let places = null;
    for (const r of repos) {
      const [state, runs, info] = await Promise.all([connected(corral, r.name), runsOf(corral, r.name), corral.forge.info(r.name).catch(() => null)]);
      places ||= state.ready;
      if (!state.hub) problems.push(`${r.name}: HF_TOKEN is not on the forge: a model can be trained, not published.`);
      if (!r.models.length) problems.push(`${r.name}: no sheet in ${r.folder}/ (${r.file}).`);
      for (const name of r.models) {
        const text = await corral.readFile(path.join(r.dir, r.folder, r.file.replace('{model}', name))).catch(() => '');
        const last = runs[name], base = first(text, 'base'), version = first(text, 'version');
        rows.push({
          id: `${r.name}|${name}`, tone: last ? last.state[1] : 'info', url: last?.url || (info ? `${info.web}/${info.kind === 'gitlab' ? '-/' : ''}${['gitea', 'forgejo'].includes(info.kind) ? 'src/branch' : 'blob'}/main/${r.folder}/${r.file.replace('{model}', name)}` : undefined), urlTitle: last ? 'The run on the forge' : 'The sheet on the forge',
          cells: { model: { text: name, mono: true, sub: r.name }, version: version || '·', base: base || '·', last: last ? { text: last.state[0], tone: last.state[1], sub: `${PLACES[last.where]?.label || last.where} · ${last.date}` } : 'never' },
          actions: [{
            label: 'Train', text: true, icon: 'play', command: 'train', args: { repo: r.name, model: name },
            confirm: `${name} · ${r.name}. The checks first, then the training, by the pipeline. Its answers are in the summary of the run, to be read before anyone uses the model.`,
            fields: [
              { id: 'where', label: 'Where', type: 'select', value: ['colab', 'server', 'kaggle'].find((x) => state.ready[x]) || 'runner', options: Object.entries(PLACES).map(([value, p]) => ({ value, label: p.label + (state.ready[value] ? '' : ' (to connect first)') })) },
              { id: 'publish', label: 'Then', type: 'select', value: 'no', options: [{ value: 'no', label: 'show the measures only' }, { value: 'private', label: 'publish it, private' }, { value: 'public', label: 'publish it, open to everyone' }] },
              { id: 'minutes', label: 'Minutes of learning (empty: all of it)', type: 'text' },
            ],
          }],
        });
      }
    }
    const one = repo || (repos.length === 1 ? repos[0].name : '');
    const mark = (id) => (places?.[id] ? 'Reconnect' : 'Connect');
    return {
      view: {
        kind: 'table', title: 'Models', icon: 'sparkles', repo: one,
        notes: [`${rows.length} model(s)`, ...(places ? [Object.keys(PLACES).filter((x) => places[x]).map((x) => PLACES[x].label).join(', ') + ' ready'] : [])],
        columns: [{ id: 'model', label: 'Model' }, { id: 'version', label: 'Version' }, { id: 'base', label: 'Starts from' }, { id: 'last', label: 'Last training', state: true }],
        rows, problems,
        empty: 'No repository trains a model: add ci/lib/model-train to its pipeline (step train), and a sheet per model.',
        actions: [
          ...(one ? [
            { label: `${mark('colab')} Google Colab`, icon: 'link', command: 'connect-colab', args: { repo: one }, title: 'Sign in with Google once: the trainings then run on a graphics card of Colab' },
            { label: `${mark('server')} a server`, icon: 'server', command: 'connect-server', args: { repo: one }, title: 'A machine of yours, over SSH', confirm: 'A key is made for the trainings alone. A terminal opens to put it on the server: its password is asked there, and only there.',
              fields: [{ id: 'host', label: 'user@machine', type: 'text', placeholder: 'ml@192.0.2.10', required: true }, { id: 'port', label: 'Port of SSH', type: 'text', value: '22' }] },
            { label: `${mark('kaggle')} Kaggle`, icon: 'link', command: 'connect-kaggle', args: { repo: one }, confirm: 'kaggle.com, Settings, API, Generate New Token. An account with a verified phone number gets the graphics card.',
              fields: [{ id: 'user', label: 'User name on Kaggle', type: 'text', required: true }, { id: 'token', label: 'API token', type: 'password', required: true }] },
          ] : []),
          { label: 'Read again', icon: 'refresh', command: 'models', args: repo ? { repo } : {} },
        ],
        foot: 'Runner: the machine of the pipelines, slow without a graphics card (CORRAL_TRAIN_RUNS_ON chooses another runner for the trainings alone). Your server: the committed files are copied there, the training goes on even if the job ends, and the next start brings the model back. Colab and Kaggle: a graphics card lent for free, within the limits of the account. No secret leaves the runner, which publishes the model itself.',
      },
    };
  },

  /** Starts the pipeline with the name of the model: the checks, then the job `train`. */
  async train({ repo, model, where = 'runner', publish = 'no', minutes = '' }, corral) {
    need(repo);
    if (!NAME.test(model || '')) throw new Error('Choose a model.');
    if (!PLACES[where] || !['no', 'private', 'public'].includes(publish)) throw new Error('Where, and what then?');
    if (minutes && !/^\d{1,5}$/.test(String(minutes).trim())) throw new Error('Minutes: a whole number.');
    const { ready, hub, keys } = await connected(corral, repo);
    if (keys.size && !ready[where]) throw new Error(`${PLACES[where].label} is not connected yet: use its button above the table.`);
    if (keys.size && publish !== 'no' && !hub) throw new Error('HF_TOKEN is not on the forge: put the token of Hugging Face in the vault, then Publish.');
    const ref = (await corral.forge.call(repo, '/').catch(() => null))?.default_branch || 'main';
    await corral.forge.call(repo, '/actions/workflows/release.yml/dispatches', { method: 'POST', body: { ref, inputs: { release: 'checks only', train: model, where, publish, minutes: String(minutes).trim() } } }).catch((e) => {
      throw new Error(/422|unexpected inputs/i.test(e.message) ? `${repo}: its pipeline does not know the trainings yet: Pipelines, Regenerate, then merge.` : e.message);
    });
    await corral.out(`${model}: started on ${PLACES[where].label}, from ${ref}`, 'ok');
    return module.exports.models({ repo }, corral);
  },

  /** Colab: the page of Google, the code it shows, and the connection into the vault. */
  async 'connect-colab'({ repo }, corral) {
    need(repo);
    return scratch(async (dir) => {
      let python = '';
      for (const p of process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']) if (!python && (await corral.exec(p, ['-c', 'import sys; sys.exit(sys.version_info < (3, 10))'])).code === 0) python = p;
      if (!python) throw new Error('Python 3.10 or later is needed on this computer to sign in: python.org/downloads.');
      await corral.out('Preparing the sign-in of Google…', 'dim');
      const run = async (program, args, options) => { const r = await corral.exec(program, args, { timeout: 300000, ...options }); if (r.code !== 0) throw new Error((r.stderr || r.stdout || 'failed').trim().split('\n').pop().slice(0, 300)); return r.stdout; };
      await run(python, ['-m', 'venv', dir]);
      const own = path.join(dir, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'), script = path.join(__dirname, 'connect_colab.py');
      // the CLI of Google for its sign-in only: its other libraries are not needed here, and some do not exist on Windows
      await run(own, ['-m', 'pip', 'install', '--quiet', '--no-deps', `google-colab-cli==${COLAB}`]);
      await run(own, ['-m', 'pip', 'install', '--quiet', 'google-auth-oauthlib>=1.2,<2']);
      const { url, state } = JSON.parse(await run(own, [script, 'url']));
      await corral.offerLink(url, 'Sign in with the Google account of Colab, allow everything asked, copy the code');
      const code = await corral.input('The code shown by Google at the end', { password: true });
      if (!code) return corral.out('Nothing changed.', 'dim');
      const credentials = (await run(own, [script, 'code'], { input: JSON.stringify({ state, code }) })).trim();
      if (JSON.parse(credentials).type !== 'authorized_user') throw new Error('Google did not give a connection.');
      return keep(corral, repo, { COLAB_CREDENTIALS: credentials }, 'Google Colab');
    });
  },

  async 'connect-kaggle'({ repo, user = '', token = '' }, corral) {
    need(repo);
    if (!/^[\w-]{2,60}$/.test(user.trim()) || !token.trim()) throw new Error('The user name of Kaggle and its token.');
    return keep(corral, repo, { KAGGLE_USERNAME: user.trim(), KAGGLE_API_TOKEN: token.trim() }, 'Kaggle');
  },

  /** A server: a key of its own, the proof of who it is, a test, then the vault. */
  async 'connect-server'({ repo, host = '', port = '22' }, corral) {
    need(repo);
    const at = host.trim(), p = String(port || '22').trim();
    if (!/^[A-Za-z0-9_.-]+@[A-Za-z0-9_.:-]+$/.test(at) || !/^\d{1,5}$/.test(p)) throw new Error('user@machine, and a port.');
    const machine = at.split('@')[1];
    return scratch(async (dir) => {
      const key = path.join(dir, 'key'), known = path.join(dir, 'known');
      const made = await corral.exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'corral-training', '-f', key]);
      if (made.code !== 0) throw new Error('ssh-keygen: ' + ((made.stderr || made.stdout).trim() || 'OpenSSH is not on this computer'));
      const scan = (await corral.exec('ssh-keyscan', ['-T', '10', '-p', p, '-t', 'ed25519,ecdsa,rsa', machine])).stdout.split('\n').filter((l) => l && !l.startsWith('#'));
      const line = scan.find((l) => / ssh-ed25519 /.test(l)) || scan[0];
      if (!line) throw new Error(`${machine}:${p} does not answer over SSH.`);
      fs.writeFileSync(known, line + '\n');
      const print = (await corral.exec('ssh-keygen', ['-lf', known])).stdout.trim();
      if (!await corral.confirm('Is this your server?', `${at} (port ${p}) shows this fingerprint:\n\n${print}\n\nIt will be the only one accepted. On the server: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`)) return corral.out('Nothing changed.', 'dim');
      const pub = fs.readFileSync(`${key}.pub`, 'utf8').trim();
      await corral.terminal('The key on the server', [`ssh -p ${p} ${at} "mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${pub}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && echo OK"`]);
      if (!await corral.confirm('Does the terminal say OK?', 'It asks the password of the server, and puts there the public key of the trainings.')) return corral.out('Nothing kept. If the terminal did say OK, a line ending with corral-training stays in ~/.ssh/authorized_keys of the server.', 'warn');
      const probe = 'uname -sm; command -v tar >/dev/null || echo "MISSING tar"; python3 -m venv --help >/dev/null 2>&1 || echo "MISSING python3 and its venv module (python3-venv)"; nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>/dev/null || echo "no graphics card seen"; df -h ~ | tail -1';
      const r = await corral.exec('ssh', ['-T', '-i', key, '-p', p, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${known}`, '-o', 'ConnectTimeout=15', at, probe], { timeout: 45000 });
      if (r.code !== 0) throw new Error(`The server refuses the key: ${(r.stderr || '').trim().split('\n').pop() || 'no answer'}`);
      for (const l of r.stdout.trim().split('\n')) await corral.out(l, l.startsWith('MISSING') ? 'bad' : 'info');
      if (/^MISSING/m.test(r.stdout)) throw new Error('Something is missing on the server (above): install it, then connect again.');
      // one line: some forges only hide a value that holds on one line
      const secret = Buffer.from(fs.readFileSync(key, 'utf8')).toString('base64');
      return keep(corral, repo, { TRAIN_SSH_HOST: at, TRAIN_SSH_PORT: p, TRAIN_SSH_KEY: secret, TRAIN_SSH_KNOWN_HOSTS: line }, 'The server');
    });
  },
};
