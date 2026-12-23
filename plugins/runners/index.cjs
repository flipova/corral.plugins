'use strict';
/**
 * The runners of the pipelines, and the switch between GitHub's hosted runners and your own machines.
 *
 * The pipelines Corral generates already read their runner from the variable CORRAL_RUNS_ON
 * (`runs-on: fromJSON(vars.CORRAL_RUNS_ON || '"ubuntu-latest"')`): unset, they run on GitHub's machines (minutes counted
 * for private repositories); set to ["self-hosted","corral"], they run on your runners (free, any repository). This
 * plugin sets that variable on each PRIVATE repository of the fleet (a variable of the organization does not reach
 * private repositories on the free plan; a public repository stays on
 * hosted runners: its minutes are free, and a pull request from a fork must never run on your machine), or on one
 * repository, and installs an official runner on this computer for the whole organization.
 *
 *   status    the switch, the runners of the organization (online, busy), and what this computer has
 *   use       local or hosted, for the organization (private repositories) or one repository
 *   install   the official GitHub runner on this computer, registered for the organization, label "corral"
 *
 * Needs the GitHub CLI signed in with an account that administers the organization (gh auth refresh -s admin:org).
 */
const path = require('path');

const LABEL = 'corral';
const LOCAL = JSON.stringify(['self-hosted', LABEL]);

async function sh(corral, program, args, opts = {}) {
  const r = await corral.exec(program, args, { timeout: 120000, ...opts });
  if (r.code === 127 && program === 'gh') throw new Error('GitHub CLI not found: install it (https://cli.github.com) and run gh auth login.');
  return r;
}
const why = (r) => (r.stderr || r.stdout || '').trim().split('\n')[0] || `exit ${r.code}`;
const json = (r) => { try { return r.code === 0 && r.stdout.trim() ? JSON.parse(r.stdout) : null; } catch { return null; } };

async function orgOf(corral) {
  const org = (await corral.env('CORRAL_ORG')) || '';
  const host = (await corral.env('CORRAL_HOST')) || 'github.com';
  if (!org) throw new Error('CORRAL_ORG is not set in corral.env.');
  if (host !== 'github.com' && !host.endsWith('.ghe.com')) throw new Error(`${host}: this plugin manages GitHub runners only.`);
  return { org, host, h: host !== 'github.com' ? ['--hostname', host] : [] };
}
const api = (corral, o, route, { method = 'GET', body } = {}) => sh(corral, 'gh', ['api', ...o.h, '-X', method, ...(body ? ['--input', '-'] : []), route], body ? { input: JSON.stringify(body) } : {});

/** The value of CORRAL_RUNS_ON for the organization and for each repository that sets its own. */
async function switchOf(corral, o) {
  const orgVar = json(await api(corral, o, `orgs/${o.org}/actions/variables/${'CORRAL_RUNS_ON'}`));
  const repos = {};
  const priv = [];
  for (const r of await corral.fleet()) {
    const info = json(await api(corral, o, `repos/${o.org}/${r.name}`));
    if (!info) continue;
    if (info.private) priv.push(r.name);
    const v = json(await api(corral, o, `repos/${o.org}/${r.name}/actions/variables/CORRAL_RUNS_ON`));
    if (v?.value) repos[r.name] = v.value;
  }
  return { org: orgVar ? { value: orgVar.value, visibility: orgVar.visibility } : null, repos, private: priv };
}
const describe = (value) => {
  if (!value) return 'hosted (GitHub, ubuntu-latest)';
  try { const v = JSON.parse(value); return Array.isArray(v) && v.includes('self-hosted') ? `your runners (${v.join(', ')})` : `hosted (${v})`; } catch { return `unreadable: ${value}`; }
};

/** The official runner archive for this computer, from the latest release (name, url, sha256). */
async function assetOf(corral) {
  const os = { linux: 'linux', darwin: 'osx', win32: 'win' }[corral.os.platform];
  const arch = { x64: 'x64', arm64: 'arm64' }[corral.os.arch];
  if (!os || !arch) throw new Error(`No official runner for ${corral.os.platform} ${corral.os.arch}.`);
  const rel = await corral.fetchJson('https://api.github.com/repos/actions/runner/releases/latest');
  const re = new RegExp(`^actions-runner-${os}-${arch}-[0-9.]+\\.(tar\\.gz|zip)$`);
  const a = (rel.assets || []).find((x) => re.test(x.name));
  if (!a || !/^sha256:[a-f0-9]{64}$/i.test(a.digest || '')) throw new Error('The latest runner release has no archive with a SHA-256 for this computer.');
  return { name: a.name, url: a.browser_download_url, sha256: a.digest.slice(7).toLowerCase(), version: rel.tag_name, zip: a.name.endsWith('.zip') };
}

/** The scopes of the token of gh, from gh auth status (null when gh is not signed in). */
async function scopesOf(corral, o) {
  const r = await corral.exec('gh', ['auth', 'status', ...o.h], { timeout: 20000 }).catch(() => ({ code: 1, stdout: '', stderr: '' }));
  const text = `${r.stdout || ''}\n${r.stderr || ''}`;
  if (!/Logged in to/i.test(text)) return null;
  const m = /Token scopes:\s*(.*)/i.exec(text);
  return m ? m[1].split(',').map((x) => x.replace(/['"\s]/g, '')).filter(Boolean) : [];
}

/** How to install Docker here: the commands for this system and its package manager. */
async function dockerPlan(corral) {
  const has = async (bin) => (await corral.exec(process.platform === 'win32' ? 'where' : 'which', [bin], { timeout: 10000 }).catch(() => ({ code: 1 }))).code === 0;
  if (corral.os.platform === 'win32') return ['winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements', 'echo Start Docker Desktop once, then Refresh in Corral'];
  if (corral.os.platform === 'darwin') return (await has('brew')) ? ['brew install --cask docker', 'open -a Docker', 'echo When the whale icon is steady, Refresh in Corral'] : ['echo Install Homebrew first: https://brew.sh, or Docker Desktop: https://docs.docker.com/desktop/setup/install/mac-install/'];
  // Linux: the official convenience script of Docker, then the service and the group of the user (the runner runs as this user)
  return ['curl -fsSL https://get.docker.com -o /tmp/get-docker.sh', 'sudo sh /tmp/get-docker.sh', 'sudo systemctl enable --now docker', 'sudo usermod -aG docker "$USER"', 'echo Docker installed: log out and in again (or restart the runner service) so the group applies, then Refresh in Corral'];
}

module.exports = {
  LOCAL, describe, scopesOf,

  /** One click: gh asks the browser for the admin:org scope (needed to read and register the runners of the organization). */
  async authorize(_args, corral) {
    const o = await orgOf(corral);
    await corral.terminal('gh: admin:org', [`gh auth refresh ${o.h.join(' ')} -s admin:org`.replace(/\s+/g, ' ').trim()]);
    await corral.out('Follow the terminal (a code to paste in the browser), then Refresh.', 'info');
  },

  /** One click: Docker for this system, in a terminal you can follow. */
  async docker(_args, corral) {
    const lines = await dockerPlan(corral);
    if (!await corral.confirm('Install Docker on this computer?', lines.join('\n'))) return module.exports.status({}, corral);
    await corral.terminal('Docker', lines);
    await corral.out('Docker is being installed in the terminal; Refresh when it is done.', 'info');
  },

  async status({ repo = '' } = {}, corral) {
    const o = await orgOf(corral);
    const sw = await switchOf(corral, o);
    const list = json(await api(corral, o, `orgs/${o.org}/actions/runners?per_page=100`));
    const runners = list?.runners || [];
    const online = runners.filter((r) => r.status === 'online' && r.labels?.some((l) => l.name === LABEL));
    const docker = (await corral.exec('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 15000 }).catch(() => ({ code: 1 }))).code === 0;
    const onLocal = sw.private.filter((n) => sw.repos[n] === LOCAL);
    const local = onLocal.length > 0 && onLocal.length >= sw.private.filter((n) => sw.repos[n] !== JSON.stringify('ubuntu-latest')).length;
    const scopes = await scopesOf(corral, o);
    const admin = !!list || (scopes || []).includes('admin:org');
    const rows = [
      { id: 'org', tone: onLocal.length && !online.length ? 'bad' : 'ok', cells: { what: `Organization ${o.org} (private repositories)`, state: `${onLocal.length} of ${sw.private.length} on your runners`, detail: onLocal.length && !online.length ? 'no runner "corral" online: the jobs wait. Switch back to GitHub machines, or start a runner' : sw.org ? 'a variable of the organization is set too: it does not reach private repositories on the free plan' : 'public repositories always run on GitHub machines' } },
      ...Object.entries(sw.repos).map(([name, value]) => ({ id: name, tone: value === LOCAL ? 'ok' : 'info', cells: { what: name, state: describe(value), detail: sw.private.includes(name) ? 'private' : 'public' }, actions: [{ label: 'Remove its setting', icon: 'sync', command: 'use', args: { target: name, mode: 'inherit' } }] })),
      ...runners.map((r) => ({ id: `runner-${r.id}`, tone: r.status === 'online' ? (r.busy ? 'info' : 'ok') : 'warn', cells: { what: `Runner ${r.name}`, state: r.status === 'online' ? (r.busy ? 'busy' : 'online, idle') : 'offline', detail: `${r.os} · ${(r.labels || []).map((l) => l.name).join(', ')}` } })),
      { id: 'gh', tone: admin ? 'ok' : 'warn', cells: { what: 'GitHub CLI', state: scopes === null ? 'not signed in' : admin ? 'can manage the runners' : 'missing the admin:org scope', detail: admin ? '' : 'one click: Authorize, then follow the terminal' }, actions: admin ? [] : [{ label: 'Authorize', text: true, icon: 'key', command: 'authorize' }] },
      { id: 'here', tone: docker ? 'ok' : 'warn', cells: { what: 'This computer', state: docker ? 'Docker ready' : 'no Docker', detail: docker ? `${corral.os.platform} ${corral.os.arch}` : 'the jobs that run in an image or start Supabase need Docker on the runner' }, actions: docker ? [] : [{ label: 'Install Docker', text: true, icon: 'download', command: 'docker' }] },
    ];
    return {
      view: {
        kind: 'table', icon: 'server', title: 'CI runners', repo,
        notes: [`${online.length} runner(s) "corral" online`, local ? 'private repositories on your runners' : 'on GitHub machines'],
        columns: [{ id: 'what', label: 'What' }, { id: 'state', label: 'State', state: true }, { id: 'detail', label: 'Detail' }],
        rows,
        problems: list ? [] : [scopes === null ? 'The GitHub CLI is not signed in: gh auth login, then Authorize' : `The runners of ${o.org} cannot be read: Authorize (admin:org), with an account that administers ${o.org}`],
        actions: [
          ...(repo ? [
            { label: `${repo}: my runners`, icon: 'server', command: 'use', args: { target: repo, mode: 'local' }, confirm: `Run the jobs of ${repo} on your runners labelled "corral"?` },
            { label: `${repo}: GitHub machines`, icon: 'globe', command: 'use', args: { target: repo, mode: 'hosted' } },
          ] : []),
          local
            ? { label: 'Back to GitHub machines', icon: 'globe', command: 'use', args: { target: 'org', mode: 'hosted' }, confirm: 'Run the private repositories on GitHub machines again (minutes counted)?' }
            : { label: 'Use my runners', icon: 'server', command: 'use', args: { target: 'org', mode: 'local' }, kind: 'primary', confirm: online.length ? 'Run the jobs of the private repositories on your runners labelled "corral"? Public repositories stay on GitHub machines.' : 'No runner "corral" is online: the jobs will wait until one starts. Switch anyway?' },
          ...(admin ? [] : [{ label: 'Authorize gh', icon: 'key', command: 'authorize', kind: 'primary' }]),
          ...(docker ? [] : [{ label: 'Install Docker', icon: 'download', command: 'docker' }]),
          { label: 'Install a runner here', icon: 'download', command: 'install' },
          { label: 'Refresh', icon: 'refresh', command: 'status' },
        ],
        foot: 'The switch is the variable CORRAL_RUNS_ON, read by the pipelines Corral generates: nothing to regenerate. A public repository never runs on your machines.',
      },
    };
  },

  /** target: org (private repositories) or a repository; mode: local, hosted, inherit (a repository only). */
  async use({ target = 'org', mode = 'local' }, corral) {
    const o = await orgOf(corral);
    if (!['local', 'hosted', 'inherit'].includes(mode)) throw new Error('mode: local, hosted or inherit.');
    let r;
    if (target === 'org') {
      // the variable is written on each private repository of the fleet: on the free plan of GitHub, a variable of the
      // organization does not reach private repositories (their jobs would stay on GitHub machines)
      const sw = await switchOf(corral, o);
      const done = [], failed = [];
      for (const name of sw.private) {
        const cur = sw.repos[name];
        if (mode === 'local' && cur === JSON.stringify('ubuntu-latest')) continue; // a repository kept on GitHub machines by hand
        if (mode !== 'local' && cur !== LOCAL) continue;
        const x = mode === 'local'
          ? await sh(corral, 'gh', ['variable', 'set', 'CORRAL_RUNS_ON', '-R', `${o.org}/${name}`, '--body', LOCAL])
          : await sh(corral, 'gh', ['variable', 'delete', 'CORRAL_RUNS_ON', '-R', `${o.org}/${name}`]);
        (x.code === 0 ? done : failed).push(name);
      }
      if (sw.org) await sh(corral, 'gh', ['variable', 'delete', 'CORRAL_RUNS_ON', '--org', o.org]);
      await corral.storage.set('org', mode).catch(() => {});
      if (failed.length) await corral.out(`not changed: ${failed.join(', ')}`, 'warn');
      await corral.out(`${done.length} private repositories: ${mode === 'local' ? 'your runners' : 'GitHub machines'}`, 'ok');
      return module.exports.status({}, corral);
    } else {
      const repo = `${o.org}/${target}`;
      if (mode === 'inherit') r = await sh(corral, 'gh', ['variable', 'delete', 'CORRAL_RUNS_ON', '-R', repo]);
      else {
        const vis = json(await api(corral, o, `repos/${repo}`))?.visibility;
        if (mode === 'local' && vis === 'public') throw new Error(`${target} is public: its minutes are free, and a pull request from a fork must not run on your machine.`);
        r = await sh(corral, 'gh', ['variable', 'set', 'CORRAL_RUNS_ON', '-R', repo, '--body', mode === 'local' ? LOCAL : JSON.stringify('ubuntu-latest')]);
      }
    }
    if (r.code !== 0 && !/not found|404/i.test(why(r))) throw new Error(`gh: ${why(r)}`);
    await corral.out(`${target === 'org' ? `${o.org} (private repositories)` : target}: ${mode === 'inherit' ? 'follows the organization' : mode === 'local' ? 'your runners' : 'GitHub machines'}`, 'ok');
    return module.exports.status({ repo: target === 'org' ? '' : target }, corral);
  },

  /** Installs the official runner on this computer and registers it for the organization (label corral). */
  async install({ folder = '' }, corral) {
    const o = await orgOf(corral);
    const fleet = await corral.fleet();
    const workspace = fleet[0]?.dir ? path.dirname(fleet[0].dir) : '';
    if (!(await scopesOf(corral, o) || []).includes('admin:org') && !json(await api(corral, o, `orgs/${o.org}/actions/runners?per_page=1`))) {
      await corral.out('gh needs the admin:org scope first: Authorize.', 'warn');
      return module.exports.status({}, corral);
    }
    const asset = await assetOf(corral);
    const host = ((await corral.exec('hostname', [], { timeout: 10000 }).catch(() => ({ stdout: '' }))).stdout || 'host').trim().replace(/[^A-Za-z0-9.-]/g, '').slice(0, 30) || 'host';
    const name = `corral-${corral.os.platform}-${host}`.slice(0, 60);
    const dir = folder || path.join(workspace || '.', '.runners', name);
    if (!await corral.confirm(`Install the GitHub runner ${asset.version} for ${o.org} in ${dir}?`, 'The archive comes from the release of actions/runner and is checked against its SHA-256. The runner executes the jobs of the private repositories of the organization: use a machine you trust. Public repositories never use it.')) return module.exports.status({}, corral);
    const token = json(await api(corral, o, `orgs/${o.org}/actions/runners/registration-token`, { method: 'POST' }))?.token;
    if (!token) {
      await corral.out(`No registration token: gh needs the admin:org scope, with an account that administers ${o.org}. Authorize opens it in a terminal.`, 'warn');
      return module.exports.status({}, corral);
    }
    const win = corral.os.platform === 'win32';
    const archive = path.join(dir, asset.name);
    if (win) {
      const ps = (cmd) => sh(corral, 'powershell', ['-NoProfile', '-Command', cmd], { timeout: 600000 });
      let r = await ps(`New-Item -ItemType Directory -Force -Path '${dir}' | Out-Null; Invoke-WebRequest -Uri '${asset.url}' -OutFile '${archive}'; (Get-FileHash -Algorithm SHA256 '${archive}').Hash.ToLower()`);
      if (r.code || !r.stdout.trim().endsWith(asset.sha256)) throw new Error('The download does not match the SHA-256 of the release.');
      r = await ps(`Expand-Archive -Force -Path '${archive}' -DestinationPath '${dir}'; Remove-Item '${archive}'`);
      if (r.code) throw new Error(`extract: ${why(r)}`);
    } else {
      await sh(corral, 'mkdir', ['-p', dir]);
      let r = await sh(corral, 'curl', ['-fsSL', '--retry', '3', '-o', archive, asset.url], { timeout: 600000 });
      if (r.code) throw new Error(`download: ${why(r)}`);
      const sum = await sh(corral, corral.os.platform === 'darwin' ? 'shasum' : 'sha256sum', corral.os.platform === 'darwin' ? ['-a', '256', archive] : [archive]);
      if (!sum.stdout.startsWith(asset.sha256)) { await sh(corral, 'rm', ['-f', archive]); throw new Error('The download does not match the SHA-256 of the release.'); }
      r = await sh(corral, 'tar', ['-xzf', archive, '-C', dir]);
      if (r.code) throw new Error(`extract: ${why(r)}`);
      await sh(corral, 'rm', ['-f', archive]);
    }
    // the token goes to the configuration program as an argument of a process, never into a terminal or a file
    const cfg = await sh(corral, win ? path.join(dir, 'config.cmd') : path.join(dir, 'config.sh'), ['--unattended', '--url', `https://${o.host}/${o.org}`, '--token', token, '--name', name, '--labels', LABEL, '--work', '_work', '--replace'], { cwd: dir, timeout: 300000 });
    if (cfg.code) throw new Error(`registration: ${why(cfg)}`);
    const start = win ? ['.\\run.cmd'] : corral.os.platform === 'linux' ? ['sudo ./svc.sh install', 'sudo ./svc.sh start'] : ['./svc.sh install', './svc.sh start'];
    await corral.terminal(`runner ${name}`, [`cd "${dir}"`, ...start]);
    await corral.out(`Runner ${name} registered for ${o.org} (label ${LABEL}). It starts in the terminal (as a service on Linux and macOS: it runs after a restart).`, 'ok');
    return module.exports.status({}, corral);
  },
};
