'use strict';
/**
 * The runners of the pipelines, and the switch between GitHub's hosted runners and your own machines.
 *
 * The pipelines Corral generates already read their runner from the variable CORRAL_RUNS_ON
 * (`runs-on: fromJSON(vars.CORRAL_RUNS_ON || '"ubuntu-latest"')`): unset, they run on GitHub's machines (minutes counted
 * for private repositories); set to ["self-hosted","corral"], they run on your runners (free, any repository). This
 * plugin sets that variable on the organization for the PRIVATE repositories only (a public repository stays on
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
  for (const r of (await corral.fleet()).filter((x) => x.cloned)) {
    const v = json(await api(corral, o, `repos/${o.org}/${r.name}/actions/variables/CORRAL_RUNS_ON`));
    if (v?.value) repos[r.name] = v.value;
  }
  return { org: orgVar ? { value: orgVar.value, visibility: orgVar.visibility } : null, repos };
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

module.exports = {
  LOCAL, describe,

  async status({ repo = '' } = {}, corral) {
    const o = await orgOf(corral);
    const sw = await switchOf(corral, o);
    const list = json(await api(corral, o, `orgs/${o.org}/actions/runners?per_page=100`));
    const runners = list?.runners || [];
    const online = runners.filter((r) => r.status === 'online' && r.labels?.some((l) => l.name === LABEL));
    const docker = (await corral.exec('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 15000 }).catch(() => ({ code: 1 }))).code === 0;
    const local = !!sw.org?.value && sw.org.value.includes('self-hosted');
    const rows = [
      { id: 'org', tone: local && !online.length ? 'bad' : 'ok', cells: { what: `Organization ${o.org} (private repositories)`, state: describe(sw.org?.value), detail: local && !online.length ? 'no runner "corral" online: the jobs wait. Switch back to hosted, or start a runner' : sw.org ? `variable visible to: ${sw.org.visibility}` : 'nothing set: GitHub machines' } },
      ...Object.entries(sw.repos).map(([name, value]) => ({ id: name, tone: 'info', cells: { what: name, state: describe(value), detail: 'its own setting, wins over the organization' }, actions: [{ label: 'Follow the organization', icon: 'sync', command: 'use', args: { target: name, mode: 'inherit' } }] })),
      ...runners.map((r) => ({ id: `runner-${r.id}`, tone: r.status === 'online' ? (r.busy ? 'info' : 'ok') : 'warn', cells: { what: `Runner ${r.name}`, state: r.status === 'online' ? (r.busy ? 'busy' : 'online, idle') : 'offline', detail: `${r.os} · ${(r.labels || []).map((l) => l.name).join(', ')}` } })),
      { id: 'here', tone: docker ? 'ok' : 'warn', cells: { what: 'This computer', state: docker ? 'Docker ready' : 'no Docker', detail: docker ? `${corral.os.platform} ${corral.os.arch}` : 'the jobs that run in an image or start Supabase need Docker on the runner' } },
    ];
    return {
      view: {
        kind: 'table', icon: 'server', title: 'CI runners', repo,
        notes: [`${online.length} runner(s) "corral" online`, local ? 'private repositories on your runners' : 'on GitHub machines'],
        columns: [{ id: 'what', label: 'What' }, { id: 'state', label: 'State', state: true }, { id: 'detail', label: 'Detail' }],
        rows,
        problems: list ? [] : [`The runners of ${o.org} cannot be read: gh auth refresh -s admin:org`],
        actions: [
          ...(repo ? [
            { label: `${repo}: my runners`, icon: 'server', command: 'use', args: { target: repo, mode: 'local' }, confirm: `Run the jobs of ${repo} on your runners labelled "corral"?` },
            { label: `${repo}: GitHub machines`, icon: 'globe', command: 'use', args: { target: repo, mode: 'hosted' } },
          ] : []),
          local
            ? { label: 'Back to GitHub machines', icon: 'globe', command: 'use', args: { target: 'org', mode: 'hosted' }, confirm: 'Run the private repositories on GitHub machines again (minutes counted)?' }
            : { label: 'Use my runners', icon: 'server', command: 'use', args: { target: 'org', mode: 'local' }, kind: 'primary', confirm: online.length ? 'Run the jobs of the private repositories on your runners labelled "corral"? Public repositories stay on GitHub machines.' : 'No runner "corral" is online: the jobs will wait until one starts. Switch anyway?' },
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
      r = mode === 'local'
        ? await sh(corral, 'gh', ['variable', 'set', 'CORRAL_RUNS_ON', '--org', o.org, '--visibility', 'private', '--body', LOCAL])
        : await sh(corral, 'gh', ['variable', 'delete', 'CORRAL_RUNS_ON', '--org', o.org]);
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
    const asset = await assetOf(corral);
    const host = ((await corral.exec('hostname', [], { timeout: 10000 }).catch(() => ({ stdout: '' }))).stdout || 'host').trim().replace(/[^A-Za-z0-9.-]/g, '').slice(0, 30) || 'host';
    const name = `corral-${corral.os.platform}-${host}`.slice(0, 60);
    const dir = folder || path.join(workspace || '.', '.runners', name);
    if (!await corral.confirm(`Install the GitHub runner ${asset.version} for ${o.org} in ${dir}?`, 'The archive comes from the release of actions/runner and is checked against its SHA-256. The runner executes the jobs of the private repositories of the organization: use a machine you trust. Public repositories never use it.')) return module.exports.status({}, corral);
    const token = json(await api(corral, o, `orgs/${o.org}/actions/runners/registration-token`, { method: 'POST' }))?.token;
    if (!token) throw new Error('No registration token: the account of gh must administer the organization (gh auth refresh -s admin:org).');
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
