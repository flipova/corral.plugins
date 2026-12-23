'use strict';
/**
 * The runners of the pipelines, and the switch between GitHub's hosted runners and your own machines.
 *
 * The pipelines Corral generates already read their runner from the variable CORRAL_RUNS_ON
 * (`runs-on: fromJSON(vars.CORRAL_RUNS_ON || '"ubuntu-latest"')`): unset, they run on GitHub's machines (minutes counted
 * for private repositories); set to ["self-hosted","corral"], they run on your runners (free, any repository). This
 * plugin sets that variable on the repositories of the fleet: the private ones by default, all of them, a selection, or
 * one by one (a variable of the organization does not reach private repositories on the free plan); a pull request
 * from a fork always runs on hosted runners (the pipelines say so). It also installs an official runner on this
 * computer for the whole organization.
 *
 *   status    the switch, the runners of the organization (online, busy), and what this computer has
 *   use       local, hosted or default, for the private repositories, all, a selection or one repository
 *   install   the official GitHub runner on this computer, registered for the organization, label "corral"
 *
 * Needs the GitHub CLI signed in with an account that administers the organization (gh auth refresh -s admin:org).
 */
const path = require('path');

const LABEL = 'corral';
// linux too: the pipelines are written for Linux (bash, apt, Linux containers), a Windows or macOS runner must not take them
const LOCAL = JSON.stringify(['self-hosted', 'linux', LABEL]);
const OLD_LOCAL = JSON.stringify(['self-hosted', LABEL]);
// the tag follows the version of the plugin and the tools chosen: a change rebuilds the image
const crypto = require('crypto');
const VERSION = require('./corral-plugin.json').version;
const imageOf = (tools) => `corral-runner:${VERSION}-${crypto.createHash('sha256').update(JSON.stringify(tools)).digest('hex').slice(0, 8)}`;

/** The toolchains the image can add, and how a repository says it needs one. */
const TOOLSETS = {
  java: { label: 'Java 21, Maven, Gradle', files: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'gradlew'] },
  go: { label: 'Go (latest)', files: ['go.mod'] },
  rust: { label: 'Rust (rustup, stable)', files: ['Cargo.toml'] },
  dotnet: { label: '.NET SDK 8', files: ['global.json'], ext: ['.csproj', '.sln', '.fsproj'] },
  deno: { label: 'Deno', files: ['deno.json', 'deno.jsonc'] },
  bun: { label: 'Bun', files: ['bun.lockb', 'bun.lock', 'bunfig.toml'] },
  php: { label: 'PHP and Composer', files: ['composer.json'] },
  ruby: { label: 'Ruby', files: ['Gemfile'] },
  cpp: { label: 'CMake, Ninja, Clang', files: ['CMakeLists.txt'] },
  playwright: { label: 'Browsers for Playwright (system libraries)', pkg: /"@?playwright/ },
};
const toolsOf = async (corral) => ({ toolsets: [], apt: '', ...((await corral.storage.get('tools').catch(() => null)) || {}) });

/** What the repositories of the fleet need: { toolset: [repositories] }. */
async function needsOf(corral) {
  const out = {};
  for (const r of (await corral.fleet()).filter((x) => x.cloned)) {
    const names = await corral.list(r.dir).catch(() => []);
    const pkg = names.includes('package.json') ? await corral.readFile(path.join(r.dir, 'package.json')).catch(() => '') : '';
    for (const [id, t] of Object.entries(TOOLSETS)) {
      const hit = (t.files || []).some((f) => names.includes(f)) || (t.ext || []).some((e) => names.some((n) => n.endsWith(e))) || (t.pkg && t.pkg.test(pkg));
      if (hit) (out[id] ||= []).push(r.name);
    }
  }
  return out;
}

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
/** Runs `fn` on each item, a few at a time (the forge answers faster to parallel calls than to a queue). */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

/**
 * The switch of each repository of the fleet. Reading it costs two calls per repository, so the answer is kept
 * (storage) and read again only when asked (fresh) or when nothing is kept yet.
 */
async function switchOf(corral, o, { fresh = false } = {}) {
  const kept = fresh ? null : await corral.storage.get('repos').catch(() => null);
  if (kept?.list) return { repos: kept.list, at: kept.at, org: kept.org || null, cached: true };
  const orgVar = json(await api(corral, o, `orgs/${o.org}/actions/variables/${'CORRAL_RUNS_ON'}`));
  const fleet = await corral.fleet();
  const list = (await pool(fleet, 6, async (r) => {
    const [info, v] = await Promise.all([api(corral, o, `repos/${o.org}/${r.name}`), api(corral, o, `repos/${o.org}/${r.name}/actions/variables/CORRAL_RUNS_ON`)]);
    const i = json(info);
    return i ? { name: r.name, private: !!i.private, value: json(v)?.value || '' } : null;
  })).filter(Boolean);
  const at = new Date().toISOString();
  await corral.storage.set('repos', { list, at, org: orgVar ? { value: orgVar.value } : null }).catch(() => {});
  return { repos: list, at, org: orgVar ? { value: orgVar.value } : null, cached: false };
}
async function remember(corral, changes) {
  const kept = await corral.storage.get('repos').catch(() => null);
  if (!kept?.list) return;
  for (const r of kept.list) if (r.name in changes) r.value = changes[r.name];
  await corral.storage.set('repos', kept).catch(() => {});
}
const ago = (iso) => { const m = Math.round((Date.now() - Date.parse(iso)) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };

/** The runners installed on this computer: their folder (kept at install, or found in <workspace>/.runners). */
async function installedHere(corral) {
  const kept = ((await corral.storage.get('installed').catch(() => null)) || []).filter((k) => !k.container);
  const fleet = await corral.fleet();
  const base = fleet[0]?.dir ? path.join(path.dirname(fleet[0].dir), '.runners') : '';
  if (base) for (const name of await corral.list(base).catch(() => [])) {
    const dir = path.join(base, name);
    const cfg = await corral.readFile(path.join(dir, '.runner')).catch(() => '');
    const agent = (() => { try { return JSON.parse(cfg.replace(/^\uFEFF/, '')).agentName; } catch { return ''; } })();
    if (agent && !kept.some((k) => k.name === agent)) kept.push({ name: agent, dir });
  }
  // the Linux runners of this computer that live in a container (Windows, macOS)
  for (const c of await containersHere(corral)) if (!kept.some((k) => k.name === c.name)) kept.push({ name: c.name, container: true, state: c.state });
  // a runner named for this computer (corral-<system>-<host>, as the install names it) is in its usual folder
  const host = ((await corral.exec('hostname', [], { timeout: 10000 }).catch(() => ({ stdout: '' }))).stdout || '').trim().replace(/[^A-Za-z0-9.-]/g, '').slice(0, 30);
  const mine = host ? `corral-${corral.os.platform}-${host}`.slice(0, 60) : '';
  if (mine && base && !kept.some((k) => k.name.toLowerCase() === mine.toLowerCase())) kept.push({ name: mine, dir: path.join(base, mine), guessed: true });
  return kept;
}
const HOSTED = JSON.stringify('ubuntu-latest');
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

const IMAGES = 'corral-runner-images';
/** How many jobs the runner of this computer takes side by side (one runner per job, in the same container). */
const parallelOf = async (corral) => Math.min(8, Math.max(1, Number(await corral.storage.get('parallel').catch(() => null)) || 3));

/** The name of the runner of this computer: drawn once, then kept (it says nothing about the computer). */
async function nameOf(corral) {
  const kept = await corral.storage.get('name').catch(() => null);
  if (kept) return kept;
  const name = `corral-runner-${crypto.randomBytes(3).toString('hex')}`;
  await corral.storage.set('name', name).catch(() => {});
  return name;
}

/** The runner containers of this computer: [{ name, state }]. */
async function containersHere(corral) {
  const ps = await corral.exec('docker', ['ps', '-a', '--filter', 'label=corral.runner=1', '--format', '{{.Names}}\t{{.State}}'], { timeout: 15000 }).catch(() => ({ code: 1, stdout: '' }));
  return ps.code ? [] : ps.stdout.split('\n').filter(Boolean).map((l) => { const [name, state] = l.split('\t'); return { name, state }; });
}

/** A runner container gone for good: stopped gently, removed with its volume, and its runner removed from the organization. */
async function dropContainer(corral, o, name) {
  await sh(corral, 'docker', ['stop', '-t', '30', name], { timeout: 60000 });
  await sh(corral, 'docker', ['rm', '-f', name]);
  await sh(corral, 'docker', ['volume', 'rm', `${name}-runner`]);
  // the images volume of an install older than the shared one
  await sh(corral, 'docker', ['volume', 'rm', `${name}-docker`]);
  const list = json(await api(corral, o, `orgs/${o.org}/actions/runners?per_page=100`))?.runners || [];
  for (const r of list.filter((x) => x.name.toLowerCase() === name.toLowerCase() || x.name.toLowerCase().startsWith(`${name.toLowerCase()}-`))) await api(corral, o, `orgs/${o.org}/actions/runners/${r.id}`, { method: 'DELETE' });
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

  async status({ repo = '', fresh = '' } = {}, corral) {
    const o = await orgOf(corral);
    const sw = await switchOf(corral, o, { fresh: fresh === 'yes' });
    const here = await installedHere(corral);
    const list = json(await api(corral, o, `orgs/${o.org}/actions/runners?per_page=100`));
    const runners = list?.runners || [];
    const online = runners.filter((r) => r.status === 'online' && r.labels?.some((l) => l.name === LABEL) && r.labels?.some((l) => l.name.toLowerCase() === 'linux'));
    const docker = (await corral.exec('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 15000 }).catch(() => ({ code: 1 }))).code === 0;
    const scopes = await scopesOf(corral, o);
    const admin = !!list || (scopes || []).includes('admin:org');
    const group = (json(await api(corral, o, `orgs/${o.org}/actions/runner-groups`))?.runner_groups || []).find((g) => g.default) || null;
    const parallel = await parallelOf(corral);
    const old = sw.repos.filter((r) => r.value === OLD_LOCAL);
    const onLocal = sw.repos.filter((r) => r.value === LOCAL);
    const priv = sw.repos.filter((r) => r.private);
    const rowOf = (r) => ({
      id: r.name,
      tone: r.value === LOCAL ? (online.length ? 'ok' : 'bad') : '',
      cells: { what: r.name, state: r.value === LOCAL ? 'your runners' : r.value === OLD_LOCAL ? 'your runners (old setting: update it)' : r.value ? 'GitHub machines (set)' : 'GitHub machines', detail: (r.private ? 'private' : 'public: pull requests from forks stay on GitHub machines') + (r.value === LOCAL && !online.length ? ' · no runner online: the jobs wait' : '') },
      actions: [
        ...(r.value === LOCAL ? [] : [{ label: 'My runners', text: true, icon: 'server', command: 'use', args: { ids: r.name, mode: 'local' }, ...(r.private ? {} : { confirm: `${r.name} is public: its minutes are free on GitHub machines. Run it on your runners anyway? Pull requests from forks stay on GitHub machines.` }) }]),
        ...(r.value === LOCAL ? [{ label: 'GitHub', text: true, icon: 'globe', command: 'use', args: { ids: r.name, mode: 'hosted' } }] : []),
        ...(r.value ? [{ label: 'Default', text: true, icon: 'sync', command: 'use', args: { ids: r.name, mode: 'inherit' } }] : []),
      ],
    });
    const rows = [
      ...sw.repos.map(rowOf),
      ...runners.map((r) => {
        const mine = here.find((x) => x.name.toLowerCase() === r.name.toLowerCase() || (x.container && r.name.toLowerCase().startsWith(`${x.name.toLowerCase()}-`)));
        const linux = (r.labels || []).some((l) => l.name.toLowerCase() === 'linux');
        return {
          id: `runner:${r.id}`, tone: !linux ? 'warn' : r.status === 'online' ? (r.busy ? 'info' : 'ok') : 'warn',
          cells: { what: `Runner ${r.name}`, state: r.status === 'online' ? (r.busy ? 'busy' : 'online, idle') : 'offline', detail: `${r.os} · ${(r.labels || []).map((l) => l.name).join(', ')}${mine ? (mine.container ? ' · in a container on this computer' : ' · on this computer') : ''}${linux ? '' : ' · not Linux: the pipelines cannot run there'}` },
          actions: [
            ...(mine && linux ? [{ label: r.status === 'online' ? 'Logs' : 'Start', text: true, icon: r.status === 'online' ? 'terminal' : 'play', command: 'start', args: { name: r.name } }] : []),
            ...(mine?.container ? [
              { label: 'Update', text: true, icon: 'refresh', command: 'container', confirm: `Rebuild the image of ${r.name} and restart it? Its registration and its Docker images are kept.` },
              ...(mine.state === 'running' ? [{ label: 'Stop', text: true, icon: 'stop', command: 'stop', args: { name: r.name } }] : []),
              { label: 'Remove', text: true, icon: 'trash', command: 'drop', args: { name: r.name }, danger: true, confirm: `Remove ${r.name}: its container, its volume and its registration in ${o.org}? The Docker images stay for the next runner.` },
            ] : []),
            ...(!linux ? [{ label: 'Remove', text: true, icon: 'trash', command: 'remove', args: { id: String(r.id), name: r.name }, danger: true, confirm: `Remove the runner ${r.name} from ${o.org}? The pipelines are written for Linux: install the Linux runner (in a container on this computer) instead.` }] : []),
          ],
        };
      }),
      ...here.filter((x) => x.container && !runners.some((r) => r.name.toLowerCase() === x.name.toLowerCase() || r.name.toLowerCase().startsWith(`${x.name.toLowerCase()}-`))).map((x) => ({
        id: `container:${x.name}`, tone: 'warn',
        cells: { what: `Container ${x.name}`, state: x.state || 'unknown', detail: 'on this computer, not registered in the organization' },
        actions: [{ label: 'Logs', text: true, icon: 'terminal', command: 'start', args: { name: x.name } }, { label: 'Remove', text: true, icon: 'trash', command: 'drop', args: { name: x.name }, danger: true, confirm: `Remove the container ${x.name} and its volume?` }],
      })),
      ...(group && sw.repos.some((r) => !r.private && (r.value === LOCAL || r.value === OLD_LOCAL)) && !group.allows_public_repositories ? [{
        id: 'system:group', tone: 'bad',
        cells: { what: `Runner group ${group.name}`, state: 'public repositories not allowed', detail: 'the jobs of the public repositories set to your runners stay queued' },
        actions: [{ label: 'Allow', text: true, icon: 'check', command: 'group', args: { id: String(group.id) }, confirm: `Let the runners of the group ${group.name} take the jobs of public repositories? Pull requests from forks still run on GitHub machines.` }],
      }] : []),
      ...(here.some((x) => x.container) ? [{
        id: 'system:parallel', tone: 'ok',
        cells: { what: 'Jobs side by side', state: `${parallel}`, detail: 'one runner per job in the container of this computer: a pipeline has several jobs, with one runner they wait in turn (queued)' },
        actions: [{ label: 'Change', text: true, icon: 'edit', command: 'parallel', fields: [{ id: 'count', label: 'Jobs side by side (1 to 8)', type: 'select', value: String(parallel), options: ['1', '2', '3', '4', '6', '8'] }] }],
      }] : []),
      { id: 'system:gh', tone: admin ? 'ok' : 'warn', cells: { what: 'GitHub CLI', state: scopes === null ? 'not signed in' : admin ? 'can manage the runners' : 'missing the admin:org scope', detail: admin ? '' : 'one click: Authorize, then follow the terminal' }, actions: admin ? [] : [{ label: 'Authorize', text: true, icon: 'key', command: 'authorize' }] },
      { id: 'system:here', tone: docker ? 'ok' : 'warn', cells: { what: 'This computer', state: docker ? 'Docker ready' : 'no Docker', detail: docker ? `${corral.os.platform} ${corral.os.arch}` : 'the jobs that run in an image or start Supabase need Docker on the runner' }, actions: docker ? [] : [{ label: 'Install Docker', text: true, icon: 'download', command: 'docker' }] },
    ];
    const none = online.length ? '' : ' No runner "corral" is online: the jobs will wait until one starts.';
    return {
      view: {
        kind: 'table', icon: 'server', title: 'CI runners', repo, select: true,
        notes: [`${online.length} runner(s) "corral" online`, `${onLocal.length} of ${sw.repos.length} repositories on your runners`, sw.cached ? `repositories read ${ago(sw.at)}` : 'repositories read now'],
        columns: [{ id: 'what', label: 'Repository or machine' }, { id: 'state', label: 'Runs on', state: true }, { id: 'detail', label: 'Detail' }],
        rows,
        problems: list ? [] : [scopes === null ? 'The GitHub CLI is not signed in: gh auth login, then Authorize' : `The runners of ${o.org} cannot be read: Authorize (admin:org), with an account that administers ${o.org}`],
        actions: [
          { label: 'Tools of the runner', icon: 'tools', command: 'tools' },
          ...(old.length ? [{ label: `Update ${old.length} old setting(s)`, icon: 'sync', kind: 'primary', command: 'use', args: { ids: old.map((r) => r.name).join(','), mode: 'local' }, title: 'They ask for any self-hosted runner, Windows included: now Linux runners only' }] : []),
          { label: 'Private ones: my runners', icon: 'server', command: 'use', kind: 'primary', args: { scope: 'private', mode: 'local' }, confirm: `Run the ${priv.length} private repositories on your runners labelled "corral"?${none}` },
          { label: 'All: my runners', icon: 'server', command: 'use', args: { scope: 'all', mode: 'local' }, confirm: `Run the ${sw.repos.length} repositories, public ones too, on your runners? The minutes of public repositories are free on GitHub machines; pull requests from forks always stay there.${none}` },
          { label: 'Selection: my runners', icon: 'server', command: 'use', selection: true, args: { mode: 'local' }, confirm: `Run the {n} selected repositories on your runners?${none}` },
          { label: 'Selection: GitHub', icon: 'globe', command: 'use', selection: true, args: { mode: 'hosted' } },
          ...(onLocal.length ? [{ label: 'All: GitHub machines', icon: 'globe', command: 'use', args: { scope: 'all', mode: 'inherit' }, confirm: 'Run every repository on GitHub machines again (minutes counted for private ones)?' }] : []),
          ...(admin ? [] : [{ label: 'Authorize gh', icon: 'key', command: 'authorize' }]),
          ...(docker ? [] : [{ label: 'Install Docker', icon: 'download', command: 'docker' }]),
          { label: 'Install a runner here', icon: 'download', command: 'install' },
          { label: 'Refresh', icon: 'refresh', command: 'status' },
          { label: 'Read the repositories again', icon: 'sync', command: 'status', args: { fresh: 'yes' }, title: 'Two calls to the forge per repository: only when something changed elsewhere' },
        ],
        foot: 'The switch is the variable CORRAL_RUNS_ON of each repository, read by the pipelines Corral generates: nothing to regenerate. Default: the private repositories. A pull request from a fork always runs on GitHub machines.',
      },
    };
  },

  /**
   * mode: local (your runners), hosted (GitHub machines, set), inherit (the setting removed: GitHub machines by default).
   * Which repositories: ids (a selection, comma-separated), target (one repository, from its pipelines screen), or
   * scope: private (default) or all. A scope never changes a repository set by hand to GitHub machines.
   */
  async use({ target = '', ids = '', scope = '', mode = 'local' }, corral) {
    const o = await orgOf(corral);
    if (!['local', 'hosted', 'inherit'].includes(mode)) throw new Error('mode: local, hosted or inherit.');
    const sw = await switchOf(corral, o);
    const named = String(ids || (target && target !== 'org' ? target : '')).split(',').map((x) => x.trim()).filter((x) => x && !x.includes(':'));
    let list;
    if (named.length) list = sw.repos.filter((r) => named.includes(r.name));
    else {
      const all = scope === 'all' || (target === 'org' && scope === 'all');
      list = sw.repos.filter((r) => (all || r.private) && !(mode === 'local' && r.value === HOSTED));
      if (mode !== 'local') list = list.filter((r) => r.value === LOCAL);
    }
    if (!list.length) { await corral.out('No repository to change.', 'dim'); return module.exports.status({}, corral); }
    const done = [], failed = [];
    for (const r of list) {
      const x = mode === 'inherit'
        ? await sh(corral, 'gh', ['variable', 'delete', 'CORRAL_RUNS_ON', '-R', `${o.org}/${r.name}`])
        : await sh(corral, 'gh', ['variable', 'set', 'CORRAL_RUNS_ON', '-R', `${o.org}/${r.name}`, '--body', mode === 'local' ? LOCAL : HOSTED]);
      (x.code === 0 || /not found|404/i.test(why(x)) ? done : failed).push(r.name);
    }
    // a variable of the organization reaches no private repository on the free plan: the repositories carry the switch
    if (sw.org) await sh(corral, 'gh', ['variable', 'delete', 'CORRAL_RUNS_ON', '--org', o.org]);
    await remember(corral, Object.fromEntries(done.map((n) => [n, mode === 'inherit' ? '' : mode === 'local' ? LOCAL : HOSTED])));
    if (failed.length) await corral.out(`not changed: ${failed.join(', ')}`, 'warn');
    await corral.out(`${done.join(', ')}: ${mode === 'local' ? 'your runners' : 'GitHub machines'}`, 'ok');
    return module.exports.status({ repo: named.length === 1 ? named[0] : '' }, corral);
  },

  /** Starts a runner of this computer in a floating window: its log (each job received, its steps, its result) stays in view. */
  async start({ name = '', dir = '' }, corral) {
    const r = dir ? { name, dir } : (await installedHere(corral)).find((x) => x.name.toLowerCase() === String(name).toLowerCase());
    if (!r) throw new Error(`${name}: not installed on this computer.`);
    if (r.container) {
      const st = await sh(corral, 'docker', ['start', r.name]);
      if (st.code) throw new Error(`docker start: ${why(st)}`);
      await corral.terminal(`runner ${r.name}`, [`docker logs -f --tail 80 ${r.name}`], { window: true });
      await corral.out(`${r.name}: running in its container (it restarts with Docker); the window shows its log, closing it does not stop the runner.`, 'info');
      return;
    }
    const win = corral.os.platform === 'win32';
    await corral.terminal(`runner ${r.name}`, [`cd "${r.dir}"`, win ? '.\\run.cmd' : './run.sh'], { window: true });
    await corral.out(`${r.name}: started in its window (closing the window stops it).`, 'info');
  },

  /**
   * On Windows and macOS: the Linux runner in a container of Docker (the pipelines are written for Linux), with its own
   * Docker daemon and its images kept in a volume; restarted by Docker with the computer. The registration token goes
   * into the container through its standard input, never an environment variable.
   */
  async container(args = {}, corral) {
    const o = await orgOf(corral);
    const docker = await corral.exec('docker', ['info', '--format', '{{.OSType}}'], { timeout: 20000 }).catch(() => ({ code: 1, stdout: '' }));
    if (docker.code || !/linux/i.test(docker.stdout)) { await corral.out('Docker (with Linux containers) is needed: Install Docker, start it, then Install a runner here again.', 'warn'); return module.exports.status({}, corral); }
    const name = await nameOf(corral);
    const existing = await containersHere(corral);
    const others = existing.filter((c) => c.name !== name);
    const update = existing.some((c) => c.name === name);
    if (!update && !await corral.confirm(`Install the Linux runner of ${o.org} in a container on this computer (${name})?`, `The pipelines are written for Linux, so on this computer the runner lives in a Linux container of Docker, with its own Docker daemon for the jobs that need one (privileged container) and its images kept between runs. The official runner is downloaded inside it and checked against its SHA-256. It executes the jobs of your repositories: use a computer you trust.${others.length ? `\n\nReplaced and removed (container and runner): ${others.map((c) => c.name).join(', ')}` : ''}`)) return module.exports.status({}, corral);
    const token = json(await api(corral, o, `orgs/${o.org}/actions/runners/registration-token`, { method: 'POST' }))?.token;
    if (!token) { await corral.out('No registration token: Authorize gh (admin:org) first.', 'warn'); return module.exports.status({}, corral); }
    await corral.out('Building the image of the runner (a few minutes the first time)…', 'info');
    const tools = await toolsOf(corral);
    const IMAGE = imageOf(tools);
    const b = await sh(corral, 'docker', ['build', '-t', IMAGE, '--build-arg', `TOOLSETS=${tools.toolsets.join(' ')}`, '--build-arg', `EXTRA_APT=${tools.apt || ''}`, path.join(__dirname, 'docker')], { timeout: 1800000 });
    if (b.code) throw new Error(`docker build: ${why(b)}`);
    // the older runners of this computer (another name, from an earlier install) go: container, volume, registration
    for (const c of others) await dropContainer(corral, o, c.name);
    // the same one is replaced: stopped gently (the runner closes its session with GitHub), its registration kept
    if (update) { await sh(corral, 'docker', ['stop', '-t', '30', name], { timeout: 60000 }); await sh(corral, 'docker', ['rm', '-f', name]); }
    const r = await sh(corral, 'docker', ['run', '-d', '--name', name, '--restart', 'unless-stopped', '--privileged', '--label', 'corral.runner=1',
      '-e', `CORRAL_URL=https://${o.host}/${o.org}`, '-e', `CORRAL_NAME=${name}`, '-e', `CORRAL_LABELS=${LABEL},linux`, '-e', `CORRAL_COUNT=${await parallelOf(corral)}`,
      '-v', `${name}-runner:/runner`, '-v', `${IMAGES}:/var/lib/docker`, IMAGE]);
    if (r.code) throw new Error(`docker run: ${why(r)}`);
    const t = await sh(corral, 'docker', ['exec', '-i', name, 'sh', '-c', 'cat > /runner/.token'], { input: token });
    if (t.code) throw new Error(`token: ${why(t)}`);
    await corral.terminal(`runner ${name}`, [`docker logs -f --tail 80 ${name}`], { window: true });
    await corral.out(`${name}: ${update ? 'rebuilt and restarted' : 'started'} in its container; its log is in the window (closing it does not stop the runner).`, 'ok');
    return module.exports.status({}, corral);
  },

  /** How many jobs side by side; applied by Update (the container is rebuilt with that many runners). */
  async parallel({ count = '3' }, corral) {
    const n = Math.min(8, Math.max(1, parseInt(count, 10) || 3));
    await corral.storage.set('parallel', n);
    await corral.out(`${n} job(s) side by side: Update the runner to apply`, 'ok');
    return module.exports.status({}, corral);
  },

  /** Lets the default runner group take the jobs of public repositories. */
  async group({ id = '' }, corral) {
    const o = await orgOf(corral);
    if (!/^\d+$/.test(String(id))) throw new Error('Choose a runner group.');
    const r = await api(corral, o, `orgs/${o.org}/actions/runner-groups/${id}`, { method: 'PATCH', body: { allows_public_repositories: true } });
    if (r.code) throw new Error(`gh: ${why(r)}`);
    await corral.out('The runners now take the jobs of public repositories too', 'ok');
    return module.exports.status({}, corral);
  },

  /** Stops a runner container of this computer (Docker no longer restarts it). */
  async stop({ name = '' }, corral) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) throw new Error('Choose a container.');
    const r = await sh(corral, 'docker', ['stop', '-t', '30', name], { timeout: 60000 });
    if (r.code) throw new Error(`docker stop: ${why(r)}`);
    await corral.out(`${name}: stopped`, 'ok');
    return module.exports.status({}, corral);
  },

  /** Removes a runner container of this computer: the container, its volume, and its registration in the organization. */
  async drop({ name = '' }, corral) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) throw new Error('Choose a container.');
    const o = await orgOf(corral);
    await dropContainer(corral, o, name);
    if ((await corral.storage.get('name').catch(() => null)) === name) await corral.storage.set('name', null).catch(() => {});
    await corral.out(`${name}: container, volume and runner removed (the Docker images stay for the next one)`, 'ok');
    return module.exports.status({}, corral);
  },

  /** The toolchains of the image of the runner: chosen, suggested by the fleet, or available. */
  async tools(_args, corral) {
    const tools = await toolsOf(corral);
    const needs = await needsOf(corral);
    const rows = Object.entries(TOOLSETS).map(([id, t]) => {
      const on = tools.toolsets.includes(id);
      return {
        id, tone: on ? 'ok' : needs[id] ? 'warn' : '',
        cells: { tool: t.label, state: on ? 'in the image' : needs[id] ? 'needed, not in the image' : 'not in the image', repos: (needs[id] || []).join(', ') },
        actions: [on ? { label: 'Remove', text: true, icon: 'minus', command: 'toolset', args: { id, on: 'no' } } : { label: 'Add', text: true, icon: 'plus', command: 'toolset', args: { id, on: 'yes' } }],
      };
    });
    const missing = Object.keys(needs).filter((id) => !tools.toolsets.includes(id));
    return {
      view: {
        kind: 'table', icon: 'tools', title: 'Tools of the runner', select: true,
        notes: ['always: git, curl, jq, Node.js LTS (npm, npx, corepack), GitHub CLI, Python 3, Docker, zstd, build tools', tools.apt ? `apt: ${tools.apt}` : 'no extra apt package'],
        columns: [{ id: 'tool', label: 'Toolchain' }, { id: 'state', label: 'State', state: true }, { id: 'repos', label: 'Needed by' }],
        rows,
        actions: [
          ...(missing.length ? [{ label: `Add what the fleet needs (${missing.length})`, icon: 'plus', kind: 'primary', command: 'toolset', args: { id: missing.join(','), on: 'yes' } }] : []),
          { label: 'Add the selection', icon: 'plus', command: 'toolset', selection: true, args: { on: 'yes' } },
          { label: 'Extra apt packages', icon: 'edit', command: 'apt', fields: [{ id: 'apt', label: 'Packages of Ubuntu 24.04, separated by spaces', value: tools.apt || '', placeholder: 'imagemagick ffmpeg sqlite3' }] },
          { label: 'Rebuild the runner with these tools', icon: 'refresh', command: 'container', confirm: 'Rebuild the image of the runner with these tools and restart it? Its registration and its Docker images are kept.' },
          { label: 'Back', icon: 'server', command: 'status' },
        ],
        foot: 'The tools go into the image of the runner: Rebuild applies them. The jobs that set up their own runtime (setup-node, setup-python, setup-java…) keep working as on GitHub machines.',
      },
    };
  },

  async toolset({ id = '', ids = '', on = 'yes' }, corral) {
    const tools = await toolsOf(corral);
    const list = String(ids || id).split(',').map((x) => x.trim()).filter((x) => TOOLSETS[x]);
    tools.toolsets = on === 'yes' ? [...new Set([...tools.toolsets, ...list])] : tools.toolsets.filter((x) => !list.includes(x));
    await corral.storage.set('tools', tools);
    await corral.out(`${list.join(', ')}: ${on === 'yes' ? 'added' : 'removed'} (Rebuild the runner to apply)`, 'ok');
    return module.exports.tools({}, corral);
  },

  async apt({ apt = '' }, corral) {
    const clean = String(apt).split(/\s+/).filter((x) => /^[a-z0-9][a-z0-9+.-]*$/.test(x)).join(' ');
    const tools = await toolsOf(corral);
    tools.apt = clean;
    await corral.storage.set('tools', tools);
    await corral.out(`apt packages: ${clean || 'none'} (Rebuild the runner to apply)`, 'ok');
    return module.exports.tools({}, corral);
  },

  /** Removes a runner from the organization (a Windows or macOS runner the pipelines cannot use). */
  async remove({ id = '', name = '' }, corral) {
    const o = await orgOf(corral);
    if (!/^\d+$/.test(String(id))) throw new Error('Choose a runner.');
    const r = await api(corral, o, `orgs/${o.org}/actions/runners/${id}`, { method: 'DELETE' });
    if (r.code) throw new Error(`gh: ${why(r)}`);
    await corral.out(`${name || id}: removed from ${o.org} (its folder on this computer can be deleted)`, 'ok');
    return module.exports.status({}, corral);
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
    if (corral.os.platform !== 'linux') return module.exports.container({}, corral);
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
    const cfg = await sh(corral, win ? path.join(dir, 'config.cmd') : path.join(dir, 'config.sh'), ['--unattended', '--url', `https://${o.host}/${o.org}`, '--token', token, '--name', name, '--labels', `${LABEL},linux`, '--work', '_work', '--replace'], { cwd: dir, timeout: 300000 });
    if (cfg.code) throw new Error(`registration: ${why(cfg)}`);
    const installed = ((await corral.storage.get('installed').catch(() => null)) || []).filter((x) => x.name !== name);
    await corral.storage.set('installed', [...installed, { name, dir }]).catch(() => {});
    await module.exports.start({ name, dir }, corral);
    await corral.out(`Runner ${name} registered for ${o.org} (label ${LABEL}) and started in its window: keep it open while it works.`, 'ok');
    return module.exports.status({}, corral);
  },
};
