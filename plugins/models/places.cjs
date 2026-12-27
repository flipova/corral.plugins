'use strict';
/** Where a model learns: each place is connected once. The connections go into the vault, then to the forge, through Corral, which asks each time; nothing is kept here. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const COLAB = '0.8.1';
const PLACES = {
  runner: { label: 'the runner of the pipelines', needs: [], about: 'The machine of the pipelines: nothing to connect, slow without a graphics card. CORRAL_TRAIN_RUNS_ON sends the trainings alone to another runner.' },
  server: { label: 'your server', needs: ['TRAIN_SSH_HOST', 'TRAIN_SSH_KEY', 'TRAIN_SSH_KNOWN_HOSTS'], connect: 'connect-server', about: 'Any Linux with Python and SSH. The committed files are copied there; the training goes on even if the job ends, and the next start brings the model back.' },
  colab: { label: 'Google Colab', needs: ['COLAB_CREDENTIALS'], connect: 'connect-colab', about: 'A graphics card lent by Google, within the limits of the account.' },
  kaggle: { label: 'Kaggle', needs: ['KAGGLE_USERNAME', 'KAGGLE_API_TOKEN'], connect: 'connect-kaggle', about: 'A graphics card lent for some hours a week. The account needs a verified phone number.' },
};
const PLAIN = new Set(['TRAIN_SSH_HOST', 'TRAIN_SSH_PORT', 'TRAIN_SSH_KNOWN_HOSTS', 'KAGGLE_USERNAME']);
const readyOf = (keys) => Object.fromEntries(Object.entries(PLACES).map(([id, p]) => [id, p.needs.every((k) => keys.includes(k))]));

/** Into the vault (what is there is replaced after a question), then to the forge. Returns the keys sent. */
async function keep(corral, repo, values, purpose) {
  const entries = Object.entries(values).filter(([, v]) => v).map(([key, value]) => ({ scope: repo, key, env: 'prod', value, secret: !PLAIN.has(key) }));
  const r = await corral.vault.fill(entries);
  const kept = new Set((r.kept || []).map((k) => k.key));
  if (kept.size) await corral.vault.update(entries.filter((e) => kept.has(e.key)));
  const sent = await corral.forge.publish(repo, 'prod', entries.map((e) => e.key), purpose);
  for (const f of sent.failed || []) await corral.out(`${f.key}: ${f.why}`, 'bad');
  if ((sent.sent || []).length === entries.length) await corral.out(`${purpose}: connected`, 'ok');
  return sent.sent || [];
}

/** A folder for a key or a tool, removed whatever happens. */
async function scratch(work) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corral-models-'));
  try { return await work(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** A code to fetch in the browser: a field closed by a click elsewhere is offered again, the sign-in is not lost. */
async function code(corral, question) {
  for (;;) {
    const given = String((await corral.input(question, { password: true })) || '').trim();
    if (given) return given;
    if (!await corral.confirm('No code yet', 'The sign-in page is still good: copy its code, then Continue to paste it. Cancel stops here, nothing is changed.')) return '';
  }
}

/** Colab: the page of Google, the code it shows, and the connection into the vault. */
const colab = (corral, repo) => scratch(async (dir) => {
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
  const given = await code(corral, 'The code shown by Google at the end (this field waits while you are in the browser)');
  if (!given) { await corral.out('Nothing changed.', 'dim'); return []; }
  const credentials = (await run(own, [script, 'code'], { input: JSON.stringify({ state, code: given }) })).trim();
  if (JSON.parse(credentials).type !== 'authorized_user') throw new Error('Google did not give a connection.');
  return keep(corral, repo, { COLAB_CREDENTIALS: credentials }, 'Google Colab');
});

async function kaggle(corral, repo, { user = '', token = '' }) {
  if (!/^[\w-]{2,60}$/.test(user.trim()) || !token.trim()) throw new Error('The user name of Kaggle and its token.');
  return keep(corral, repo, { KAGGLE_USERNAME: user.trim(), KAGGLE_API_TOKEN: token.trim() }, 'Kaggle');
}

/** A server: a key of its own, the proof of who it is, a test, then the vault. */
async function server(corral, repo, { host = '', port = '22' }) {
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
    if (!await corral.confirm('Is this your server?', `${at} (port ${p}) shows this fingerprint:\n\n${print}\n\nIt will be the only one accepted. On the server: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`)) { await corral.out('Nothing changed.', 'dim'); return []; }
    const pub = fs.readFileSync(`${key}.pub`, 'utf8').trim();
    await corral.terminal('The key on the server', [`ssh -p ${p} ${at} "mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${pub}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && echo OK"`]);
    if (!await corral.confirm('Does the terminal say OK?', 'It asks the password of the server, and puts there the public key of the trainings.')) { await corral.out('Nothing kept. If the terminal did say OK, a line ending with corral-training stays in ~/.ssh/authorized_keys of the server.', 'warn'); return []; }
    const probe = 'uname -sm; command -v tar >/dev/null || echo "MISSING tar"; python3 -m venv --help >/dev/null 2>&1 || echo "MISSING python3 and its venv module (python3-venv)"; nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>/dev/null || echo "no graphics card seen"; df -h ~ | tail -1';
    const r = await corral.exec('ssh', ['-T', '-i', key, '-p', p, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${known}`, '-o', 'ConnectTimeout=15', at, probe], { timeout: 45000 });
    if (r.code !== 0) throw new Error(`The server refuses the key: ${(r.stderr || '').trim().split('\n').pop() || 'no answer'}`);
    for (const l of r.stdout.trim().split('\n')) await corral.out(l, l.startsWith('MISSING') ? 'bad' : 'info');
    if (/^MISSING/m.test(r.stdout)) throw new Error('Something is missing on the server (above): install it, then connect again.');
    // one line: some forges only hide a value that holds on one line
    const secret = Buffer.from(fs.readFileSync(key, 'utf8')).toString('base64');
    return keep(corral, repo, { TRAIN_SSH_HOST: at, TRAIN_SSH_PORT: p, TRAIN_SSH_KEY: secret, TRAIN_SSH_KNOWN_HOSTS: line }, 'The server');
  });
}

module.exports = { PLACES, readyOf, code, colab, kaggle, server };
