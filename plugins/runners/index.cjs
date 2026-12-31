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
 *   activity  what runs now (each runner, its repository, its pipeline), and the jobs that wait for a runner, in order
 *   order     the jobs that wait, in the order chosen: the pipelines that must go after are put back in the queue
 *   skip      the waiting pipelines whose branch is already merged: cancelled, from the screen or by themselves
 *   service   the runners of this computer start with it, whether Corral is open or not (service.cjs)
 *   parallel  how many runners this computer has (recommended from the processors and the memory Docker has), each in its
 *             own container with its own Docker daemon: GitHub gives each waiting job to the first one free
 *
 * Needs the GitHub CLI signed in with an account that administers the organization (gh auth refresh -s admin:org).
 */
const path = require('path');
const service = require('./service.cjs');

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
  if (!org) throw new Error('The organization is unknown: give the starter folder a git remote, or set CORRAL_ORG in corral.env.');
  if (host !== 'github.com' && !host.endsWith('.ghe.com')) throw new Error(`${host}: this plugin manages GitHub runners only.`);
  return { org, host, h: host !== 'github.com' ? ['--hostname', host] : [] };
}
const api = (corral, o, route, { method = 'GET', body } = {}) => sh(corral, 'gh', ['api', ...o.h, '-X', method, ...(body ? ['--input', '-'] : []), route], body ? { input: JSON.stringify(body) } : {});

const minutes = (iso, now = Date.now()) => { const m = Math.max(0, Math.floor((now - Date.parse(iso)) / 60000)); return m < 1 ? 'less than a minute' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}`; };
const selfHosted = (labels) => (labels || []).some((l) => String(l).toLowerCase() === 'self-hosted');
/** Can this runner take a job that asks for these labels? */
const takes = (runner, labels) => labels.every((l) => (runner.labels || []).some((x) => x.name.toLowerCase() === String(l).toLowerCase()));

/** The names of the repositories that have pipelines: those of the last reading, else the fleet. */
async function reposOf(corral) {
  const kept = await corral.storage.get('repos').catch(() => null);
  return [...new Set([...(kept?.list || []).map((r) => r.name), ...(await corral.fleet()).map((r) => r.name)])];
}

/**
 * The jobs that run and those that wait, in every repository: { running, waiting, unread }. Two small calls per
 * repository (the runs in progress, the runs queued), then one per run found: a run in progress can hold jobs that wait.
 */
async function jobsNow(corral, o) {
  const names = await reposOf(corral);
  const unread = [];
  const runs = (await pool(names.flatMap((name) => ['in_progress', 'queued'].map((status) => ({ name, status }))), 8, async ({ name, status }) => {
    const r = await api(corral, o, `repos/${o.org}/${name}/actions/runs?status=${status}&per_page=50`);
    const list = json(r)?.workflow_runs;
    // a repository not yet on the forge, or without pipelines, has nothing to say
    if (!list && !/404/.test(why(r))) unread.push(name);
    return (list || []).map((run) => ({ name, run }));
  })).flat();
  const once = [...new Map(runs.map((x) => [x.run.id, x])).values()];
  const jobs = (await pool(once, 8, async ({ name, run }) => {
    const all = json(await api(corral, o, `repos/${o.org}/${name}/actions/runs/${run.id}/jobs?per_page=100`))?.jobs || [];
    const held = heldWhy(run, all);
    return all.filter((j) => j.status === 'in_progress' || j.status === 'queued').map((j) => ({
      run: `${name}/${run.id}`, held, started: all.some((x) => x.status === 'in_progress'), born: run.created_at, head: `${run.head_repository?.owner?.login || o.org}:${run.head_branch || ''}`, id: j.id, repo: name, pipeline: j.workflow_name || run.name || '', job: j.name, title: String(run.display_title || '').slice(0, 90), branch: j.head_branch || run.head_branch || '',
      status: j.status, runner: j.runner_name || '', labels: j.labels || [], at: (j.status === 'queued' ? j.created_at : j.started_at) || j.created_at || run.created_at, url: j.html_url || run.html_url,
    }));
  })).flat();
  const byAge = (a, b) => Date.parse(a.at) - Date.parse(b.at);
  return { running: jobs.filter((j) => j.status === 'in_progress').sort(byAge), waiting: jobs.filter((j) => j.status === 'queued').sort(byAge), unread: [...new Set(unread)] };
}

/** Why a pipeline cannot go back to the end of the queue; '' when it can. */
function heldWhy(run, jobs) {
  if (jobs.some((j) => j.status === 'in_progress')) return 'Already started: it keeps its place.';
  if (Number(run.run_attempt) >= 50) return 'Started again 50 times already, the limit of GitHub: it keeps its place.';
  if (Date.now() - Date.parse(run.created_at) > 29 * 86400000) return 'More than 29 days old: GitHub would not start it again. It keeps its place.';
  return '';
}

/**
 * GitHub gives the oldest job first and has no priority: the only way to go before is that the others go after. From the
 * order wanted (keys), those to put back in the queue, in order: everything from the first one that is out of place. What
 * is `held` stays where it is.
 */
function requeuePlan(wanted, queue) {
  const place = new Map(queue.map((x, i) => [x.run, i]));
  const out = []; let last = -1, late = false;
  for (const key of [...new Set(wanted)]) {
    const at = place.get(key);
    if (at === undefined || queue[at].held) continue;
    if (!late && at > last) last = at; else { late = true; out.push(queue[at]); }
  }
  return out;
}
// branches that live on after a merge: what waits on them (a delivery, often) still counts
const LASTING = /^(main|master|trunk|develop|dev|staging|preprod|prod|production)$|^(release|support|hotfix)s?\//i;
/**
 * The waiting pipelines that no longer serve: their branch was merged after they were created. Keys of the runs. One
 * call per branch. A branch used again since, or that lives on (main, develop, release/…), is left alone.
 */
async function mergedRuns(corral, o, waiting) {
  const runs = [...new Map(waiting.filter((j) => j.branch && !LASTING.test(j.branch)).map((j) => [j.run, j])).values()];
  const heads = [...new Map(runs.map((j) => [`${j.repo} ${j.head}`, j])).entries()];
  const pulls = new Map(await pool(heads, 8, async ([key, j]) => [key, json(await api(corral, o, `repos/${o.org}/${j.repo}/pulls?state=all&per_page=20&head=${encodeURIComponent(j.head)}`)) || []]));
  return new Set(runs.filter((j) => {
    const list = pulls.get(`${j.repo} ${j.head}`);
    return !list.some((p) => p.state === 'open' || p.head?.repo?.default_branch === j.branch) && list.some((p) => p.merged_at && Date.parse(j.born) <= Date.parse(p.merged_at));
  }).map((j) => j.run));
}
async function cancelRuns(corral, o, list) {
  const failed = [];
  await pool(list, 4, async (j) => { const [repo, id] = j.run.split('/'); const r = await api(corral, o, `repos/${o.org}/${repo}/actions/runs/${id}/cancel`, { method: 'POST' }); if (r.code) failed.push(`${j.repo} · ${j.pipeline} (${j.branch}): ${why(r)}`); });
  return failed;
}
const queueOf = (waiting) => [...new Map(waiting.filter((j) => selfHosted(j.labels)).map((j) => [j.run, j])).values()];
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Starts again what `order` cancelled; what is done leaves the list at once, so that nothing is forgotten if Corral closes. */
async function startAgain(corral, o, list, pause = 1200) {
  const failed = [];
  let left = [...list];
  for (const x of list) {
    const [repo, id] = x.run.split('/'); const at = `repos/${o.org}/${repo}/actions/runs/${id}`;
    let r;
    for (let i = 0; i < 4; i++) {
      // only what was cancelled: one that ended by itself meanwhile must not run twice
      const now = json(await api(corral, o, at));
      if (now && (now.status !== 'completed' || now.conclusion !== 'cancelled')) { r = { code: 0, kept: true }; break; }
      // the jobs already passed are kept; a pipeline with none starts again whole
      r = await api(corral, o, `${at}/rerun-failed-jobs`, { method: 'POST' });
      if (r.code) r = await api(corral, o, `${at}/rerun`, { method: 'POST' });
      if (!r.code) break;
      await sleep(pause * (i + 1));
    }
    if (r.code) failed.push({ ...x, why: why(r) });
    else if (!r.kept) await corral.out(`${x.name}: back in the queue`, 'ok');
    left = left.filter((y) => y !== x);
    await corral.storage.set('requeue', left.length ? { at: Date.now(), list: left } : null);
    if (left.length) await sleep(pause); // the order of the queue is the one of these calls
  }
  return failed;
}

/** The workflows of the clones that name a machine of GitHub themselves: the switch does not reach them. { repo: [files] } */
async function fixedWorkflows(corral) {
  const out = {};
  for (const r of (await corral.fleet()).filter((x) => x.cloned)) {
    const dir = path.join(r.dir, '.github', 'workflows');
    for (const f of (await corral.list(dir).catch(() => [])).map((x) => path.basename(x)).filter((x) => /\.ya?ml$/.test(x))) {
      const text = await corral.readFile(path.join(dir, f)).catch(() => '');
      if (/^\s*runs-on:\s*["']?ubuntu-/m.test(text)) (out[r.name] ||= []).push(f);
    }
  }
  return out;
}

/** The job of the moment of a runner container of this computer, from the sign it keeps (docker/job-sign.sh); '' when free or unknown. */
async function signOf(corral, name) {
  const r = await corral.exec('docker', ['exec', name, 'sh', '-c', 'cat /runner/*/.job 2>/dev/null'], { timeout: 10000 }).catch(() => ({ stdout: '' }));
  return (r.stdout || '').split('\n').filter(Boolean).map((l) => { const [repo, flow, job] = l.split('\t'); return `${repo} · ${flow} · ${job}`; }).join(', ');
}

/** The value of CORRAL_RUNS_ON for the organization and for each repository that sets its own. */
/** Runs `fn` on each item, a few at a time (the forge answers faster to parallel calls than to a queue). */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

const LIST = 2; // the layout of the list kept: an older one is read again

/**
 * The repository of the starter folder (repos.txt, corral.env): it has a pipeline like the others but repos.txt does not
 * list it. Corral says its name (CORRAL_STARTER_REPO); else it is the repository of the organization, out of the fleet,
 * that holds a repos.txt. '' when there is none.
 */
async function starterOf(corral, o, fleet) {
  const known = new Set(fleet.map((r) => r.name.toLowerCase()));
  const said = (await corral.env('CORRAL_STARTER_REPO')) || '';
  if (said) return known.has(said.toLowerCase()) ? '' : said;
  const others = (json(await api(corral, o, `orgs/${o.org}/repos?per_page=100&sort=pushed`)) || []).filter((r) => !r.archived && !known.has(r.name.toLowerCase())).slice(0, 10);
  const hit = await pool(others, 5, async (r) => !!json(await api(corral, o, `repos/${o.org}/${r.name}/contents/repos.txt`))?.sha);
  return others.find((_, i) => hit[i])?.name || '';
}

/** The last pipeline, when GitHub refused to start its jobs (account payment, spending limit): a job failed without a runner nor a step. */
async function refusedRun(corral, o, name) {
  const run = json(await api(corral, o, `repos/${o.org}/${name}/actions/runs?per_page=1`))?.workflow_runs?.[0];
  if (!run || run.conclusion !== 'failure') return null;
  const jobs = json(await api(corral, o, `repos/${o.org}/${name}/actions/runs/${run.id}/jobs?per_page=100`))?.jobs || [];
  return jobs.some((j) => j.conclusion === 'failure' && !j.runner_name && !(j.steps || []).length) ? { id: run.id, title: String(run.display_title || '').slice(0, 80) } : null;
}

/** What the forge holds for one repository: its variable (unset: it has none; unread: the forge did not say). null: not on the forge. */
async function readRepo(corral, o, r) {
  const [info, v] = await Promise.all([api(corral, o, `repos/${o.org}/${r.name}`), api(corral, o, `repos/${o.org}/${r.name}/actions/variables/CORRAL_RUNS_ON`)]);
  const i = json(info);
  if (!i) return null;
  const value = json(v)?.value || '';
  const state = value ? {} : /404/.test(why(v)) || v.code === 0 ? { unset: true } : { unread: why(v).slice(0, 120) };
  const refused = i.private && !/self-hosted/.test(value) ? await refusedRun(corral, o, r.name) : null;
  return { name: r.name, private: !!i.private, value, ...state, ...(r.starter ? { starter: true } : {}), ...(refused ? { refused } : {}) };
}

const KEPT = 5 * 60000; // how long what was read is believed: a variable can be removed on the forge, a repository created again
/**
 * The switch of each repository of the fleet, the starter one first. Reading it costs two calls per repository, so the answer is kept
 * (storage) for five minutes. A repository that joined the fleet since, or named in `verify`, is always read: a list kept from before it
 * existed would leave it on GitHub machines without a word.
 */
async function switchOf(corral, o, { fresh = false, verify = [] } = {}) {
  const kept = fresh ? null : await corral.storage.get('repos').catch(() => null);
  if (kept?.list && kept.v === LIST && Date.now() - Date.parse(kept.at) < KEPT) {
    const fleet = await corral.fleet();
    const has = new Set(kept.list.map((r) => r.name));
    const again = [...fleet.filter((r) => !has.has(r.name) || verify.includes(r.name)), ...kept.list.filter((r) => r.starter && verify.includes(r.name))];
    if (!again.length) return { repos: kept.list, at: kept.at, org: kept.org || null, cached: true };
    const read = await pool(again, 6, (r) => readRepo(corral, o, r));
    const news = new Map(again.map((r, i) => [r.name, read[i]]));
    const names = new Set(fleet.map((r) => r.name));
    const list = [...kept.list.filter((r) => r.starter || names.has(r.name)).map((r) => (news.has(r.name) ? news.get(r.name) : r)), ...again.filter((r) => !has.has(r.name)).map((r) => news.get(r.name))].filter(Boolean);
    await corral.storage.set('repos', { ...kept, list }).catch(() => {});
    return { repos: list, at: kept.at, org: kept.org || null, cached: true };
  }
  const orgVar = json(await api(corral, o, `orgs/${o.org}/actions/variables/${'CORRAL_RUNS_ON'}`));
  const fleet = await corral.fleet();
  const start = await starterOf(corral, o, fleet);
  const list = (await pool([...(start ? [{ name: start, starter: true }] : []), ...fleet], 6, (r) => readRepo(corral, o, r))).filter(Boolean);
  const at = new Date().toISOString();
  await corral.storage.set('repos', { v: LIST, list, at, org: orgVar ? { value: orgVar.value } : null }).catch(() => {});
  return { repos: list, at, org: orgVar ? { value: orgVar.value } : null, cached: false };
}
/** Does the forge hold this value for the repository? Asked three times: a variable just written can take a moment to be read. */
async function holds(corral, o, name, value) {
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(module.exports.PAUSE);
    if (json(await api(corral, o, `repos/${o.org}/${name}/actions/variables/CORRAL_RUNS_ON`))?.value === value) return true;
  }
  return false;
}
async function remember(corral, changes) {
  const kept = await corral.storage.get('repos').catch(() => null);
  if (!kept?.list) return;
  for (const r of kept.list) if (r.name in changes) { r.value = changes[r.name]; delete r.refused; delete r.unread; delete r.unset; if (!r.value) r.unset = true; }
  await corral.storage.set('repos', kept).catch(() => {});
}
/**
 * Do the private repositories go to your runners? What was chosen with « Private ones » or « All » is kept; before it was, it is read in the
 * repositories: most of the private ones are there.
 */
async function privateIsLocal(corral, repos) {
  const chosen = await corral.storage.get('private').catch(() => null);
  if (chosen) return chosen === 'local';
  const priv = repos.filter((r) => r.private);
  const local = priv.filter((r) => r.value === LOCAL || r.value === OLD_LOCAL).length;
  return local * 2 > priv.length;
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
const MAX_RUNNERS = 16;
/** What one runner needs to run a job of the fleet (a build, or a local Supabase and its tests), and what the computer keeps. */
const PER_RUNNER = { cpus: 2, gb: 2.5 };
const KEPT_GB = 1.5;

/** How many runners this power carries: { count, why }. The scarcer of processors and memory decides; at least one. */
function recommend({ cpus = 0, gb = 0 } = {}) {
  if (!cpus || !gb) return null;
  const byCpu = Math.floor(cpus / PER_RUNNER.cpus);
  const byMemory = Math.floor((gb - KEPT_GB) / PER_RUNNER.gb);
  const count = Math.min(MAX_RUNNERS, Math.max(1, Math.min(byCpu, byMemory)));
  const limit = byMemory < byCpu ? 'memory' : 'processors';
  return { count, limit, why: `${cpus} processors and ${gb.toFixed(1)} GB for Docker, about ${PER_RUNNER.cpus} processors and ${PER_RUNNER.gb} GB per runner; limited by ${limit}` };
}

/** The power Docker has here (on Windows and macOS the share given to its virtual machine, not the whole computer). */
async function machineOf(corral) {
  const r = await corral.exec('docker', ['info', '--format', '{{.NCPU}} {{.MemTotal}}'], { timeout: 20000 }).catch(() => ({ code: 1, stdout: '' }));
  const m = /^(\d+) (\d+)/.exec((r.stdout || '').trim());
  return r.code || !m ? null : { cpus: Number(m[1]), gb: Number(m[2]) / 1024 ** 3 };
}

/** How many runners this computer should have: the number chosen, else the one recommended for its power. */
async function wantedOf(corral, advice) {
  const chosen = Number(await corral.storage.get('parallel').catch(() => null)) || 0;
  return Math.min(MAX_RUNNERS, Math.max(1, chosen || advice?.count || 1));
}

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

/** The containers of the pool are <name>, <name>.2, <name>.3… (a dot: <name>-2 is a slot inside an older container). */
const inPool = (name, base) => name === base || (name.startsWith(`${base}.`) && /^\d+$/.test(name.slice(base.length + 1)));

/** The same containers with how many jobs each takes side by side (more than one: installed by an older version). */
async function poolOf(corral, containers) {
  return Promise.all(containers.map(async (c) => {
    const r = await corral.exec('docker', ['inspect', '--format', '{{range .Config.Env}}{{println .}}{{end}}', c.name], { timeout: 15000 }).catch(() => ({ stdout: '' }));
    return { ...c, slots: Number(/^CORRAL_COUNT=(\d+)/m.exec(r.stdout || '')?.[1]) || 1 };
  }));
}

/** The runners of the organization, or null when they cannot be read. */
const runnersOfOrg = async (corral, o) => json(await api(corral, o, `orgs/${o.org}/actions/runners?per_page=100`))?.runners || null;
const runnersIn = (runners, name) => runners.filter((r) => r.name.toLowerCase() === name.toLowerCase() || r.name.toLowerCase().startsWith(`${name.toLowerCase()}-`));

const SHARED = 'corral-ci-environments';
/** Creates the container of one runner and gives it its registration token (standard input, never an environment variable). */
async function createContainer(corral, o, { name, image, token, images }) {
  const r = await sh(corral, 'docker', ['run', '-d', '--name', name, '--restart', 'unless-stopped', '--privileged', '--label', 'corral.runner=1',
    '-e', `CORRAL_URL=https://${o.host}/${o.org}`, '-e', `CORRAL_NAME=${name}`, '-e', `CORRAL_LABELS=${LABEL},linux`, '-e', 'CORRAL_COUNT=1',
    '-v', `${name}-runner:/runner`, '-v', `${images}:/var/lib/docker`,
    // the installed environments and the npm cache, shared by the runners of this computer: what one installed, the others put back
    '-v', `${SHARED}:/corral-ci`, '-e', 'CORRAL_ENV_STORE=/corral-ci/env', '-e', 'NPM_CONFIG_CACHE=/corral-ci/npm', image]);
  if (r.code) throw new Error(`docker run ${name}: ${why(r)}`);
  const t = await sh(corral, 'docker', ['exec', '-i', name, 'sh', '-c', 'cat > /runner/.token'], { input: token });
  if (t.code) throw new Error(`token of ${name}: ${why(t)}`);
}

/** The image of the runner with the tools chosen (built when something changed); its name. */
async function buildImage(corral) {
  await corral.out('Building the image of the runners (a few minutes the first time)…', 'info');
  const tools = await toolsOf(corral);
  const image = imageOf(tools);
  const b = await sh(corral, 'docker', ['build', '-t', image, '--build-arg', `TOOLSETS=${tools.toolsets.join(' ')}`, '--build-arg', `EXTRA_APT=${tools.apt || ''}`, path.join(__dirname, 'docker')], { timeout: 1800000 });
  if (b.code) throw new Error(`docker build: ${why(b)}`);
  return image;
}
const tokenOf = async (corral, o) => json(await api(corral, o, `orgs/${o.org}/actions/runners/registration-token`, { method: 'POST' }))?.token;

/**
 * Brings the pool to `wanted` runners. Adding never touches the runners that work; removing takes the last ones first
 * and leaves a runner that has a job: its registration is deleted first, which GitHub refuses while it is busy.
 */
async function scale(corral, o, wanted, { image = '', token = '' } = {}) {
  const base = await nameOf(corral);
  const pool = await poolOf(corral, (await containersHere(corral)).filter((c) => inPool(c.name, base)));
  let have = pool.reduce((n, c) => n + c.slots, 0);
  const added = [], removed = [], busy = [];
  if (have < wanted) {
    token ||= await tokenOf(corral, o);
    if (!token) { await corral.out('No registration token: Authorize gh (admin:org) first.', 'warn'); return { added, removed, busy, have }; }
    image ||= await buildImage(corral);
    const names = new Set(pool.map((c) => c.name));
    for (let i = 1; have < wanted; i++) {
      const name = i === 1 ? base : `${base}.${i}`;
      if (names.has(name)) continue;
      // a Docker daemon owns its images: the first runner keeps the volume of the earlier installs, each other has its own
      await createContainer(corral, o, { name, image, token, images: i === 1 ? IMAGES : `${name}-docker` });
      added.push(name); have++;
      await corral.out(`${name}: started`, 'ok');
    }
  } else if (have > wanted) {
    const runners = await runnersOfOrg(corral, o);
    if (!runners) { await corral.out('The runners of the organization cannot be read, so whether they have a job is unknown: nothing removed. Authorize gh first.', 'warn'); return { added, removed, busy, have }; }
    const rank = (c) => (c.name === base ? 1 : Number(c.name.slice(base.length + 1)));
    for (const c of [...pool].sort((x, y) => rank(y) - rank(x))) {
      if (have - c.slots < wanted) continue;
      if (!await release(corral, o, runnersIn(runners, c.name))) { busy.push(c.name); continue; }
      await dropContainer(corral, o, c.name);
      removed.push(c.name); have -= c.slots;
      await corral.out(`${c.name}: removed`, 'ok');
    }
  }
  return { added, removed, busy, have };
}

/** Deletes registrations; false as soon as one has a job (GitHub refuses to delete a busy runner). */
async function release(corral, o, list) {
  if (list.some((r) => r.busy)) return false;
  for (const r of list) {
    const d = await api(corral, o, `orgs/${o.org}/actions/runners/${r.id}`, { method: 'DELETE' });
    if (d.code && !/404|not found/i.test(why(d))) return false;
  }
  return true;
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

/** The two sections of the plugin, in the header of each. */
const sections = (now) => [
  { label: 'Activity and queue', icon: 'layers', command: 'activity', navigation: true, active: now === 'activity' },
  { label: 'Settings', icon: 'server', command: 'status', navigation: true, active: now === 'status' },
];

/** What starting with the computer means here, said plainly. */
function bootDetail(b) {
  if (!b.can) return b.wsl ? 'this WSL distribution has no systemd: its Docker is started by hand' : `${b.engine}: use its own setting`;
  const session = `${b.engine} does not run without a session: after a restart, the runners are ready once you sign in`;
  if (b.kind === 'systemd') return b.on ? `${b.wsl ? 'with this WSL distribution, once Windows starts it' : 'before anyone signs in, Corral closed'}; the containers follow Docker` : 'after a restart, the jobs wait until Docker is started by hand';
  return b.on ? `Corral closed too. ${session}${b.by === 'docker' ? ' (setting of Docker Desktop)' : ''}` : `after a restart, the jobs wait until ${b.engine} is opened`;
}

module.exports = {
  LOCAL, describe, scopesOf, recommend, requeuePlan, PAUSE: 1500,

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
    const sw = await switchOf(corral, o, { fresh: fresh === 'yes', verify: repo ? [repo] : [] });
    const here = await installedHere(corral);
    const list = json(await api(corral, o, `orgs/${o.org}/actions/runners?per_page=100`));
    const runners = list?.runners || [];
    const online = runners.filter((r) => r.status === 'online' && r.labels?.some((l) => l.name === LABEL) && r.labels?.some((l) => l.name.toLowerCase() === 'linux'));
    const docker = (await corral.exec('docker', ['version', '--format', '{{.Server.Version}}'], { timeout: 15000 }).catch(() => ({ code: 1 }))).code === 0;
    const scopes = await scopesOf(corral, o);
    const admin = !!list || (scopes || []).includes('admin:org');
    const group = (json(await api(corral, o, `orgs/${o.org}/actions/runner-groups`))?.runner_groups || []).find((g) => g.default) || null;
    const advice = docker ? recommend((await machineOf(corral)) || undefined) : null;
    const pool = await poolOf(corral, here.filter((x) => x.container));
    const capacity = pool.reduce((n, c) => n + c.slots, 0);
    const wanted = await wantedOf(corral, advice);
    const shared = pool.filter((c) => c.slots > 1);
    // a runner whose own Docker is down is online for GitHub, takes the jobs and fails them
    const down = (await Promise.all(pool.filter((c) => c.state === 'running').map(async (c) => ((await corral.exec('docker', ['exec', c.name, 'docker', 'info'], { timeout: 15000 }).catch(() => ({ code: 1 }))).code ? c.name : '')))).filter(Boolean);
    const busy = online.filter((r) => r.busy).length;
    const full = online.length > 0 && busy >= online.length;
    const target = full ? Math.max(wanted, advice?.count || 1) : wanted; // a number chosen on purpose is only questioned when jobs wait
    const old = sw.repos.filter((r) => r.value === OLD_LOCAL);
    const onLocal = sw.repos.filter((r) => r.value === LOCAL);
    const priv = sw.repos.filter((r) => r.private);
    // private repositories go to your runners, and these have no variable: created since, or it was removed on the forge
    const left = (await privateIsLocal(corral, sw.repos)) ? priv.filter((r) => r.unset) : [];
    const unread = sw.repos.filter((r) => r.unread);
    const refused = sw.repos.filter((r) => r.refused && r.value !== LOCAL && !left.includes(r));
    const fixed = await fixedWorkflows(corral).catch(() => ({}));
    const ignored = onLocal.filter((r) => fixed[r.name]);
    const boot = pool.length ? await service.stateOf(corral) : null;
    const units = Object.fromEntries(await Promise.all(corral.os.platform === 'linux' ? here.filter((x) => x.dir && !x.guessed).map(async (x) => [x.name.toLowerCase(), await service.unitOf(corral, x.dir)]) : []));
    const rowOf = (r) => ({
      id: r.name,
      tone: r.value === LOCAL ? (online.length ? 'ok' : 'bad') : r.refused || left.includes(r) ? 'bad' : r.unread ? 'warn' : '',
      cells: { what: r.name, state: r.value === LOCAL ? 'your runners' : r.value === OLD_LOCAL ? 'your runners (old setting: update it)' : r.value ? 'GitHub machines (set)' : r.unread ? 'unknown' : left.includes(r) ? 'GitHub machines: CORRAL_RUNS_ON is missing' : 'GitHub machines', detail: (r.starter ? 'starter repository (repos.txt) · ' : '') + (r.refused ? 'GitHub refused to start its last pipeline · ' : '') + (r.unread ? `its variable cannot be read (${r.unread}) · ` : '') + (r.private ? 'private' : 'public: pull requests from forks stay on GitHub machines') + (r.value === LOCAL && !online.length ? ' · no runner online: the jobs wait' : '') },
      actions: [
        ...(r.value === LOCAL ? [] : [{ label: 'My runners', text: true, icon: 'server', command: 'use', args: { ids: r.name, mode: 'local' }, ...(r.private ? {} : { confirm: `${r.name} is public: its minutes are free on GitHub machines. Run it on your runners anyway? Pull requests from forks stay on GitHub machines.` }) }]),
        ...(r.value === LOCAL ? [{ label: 'GitHub', text: true, icon: 'globe', command: 'use', args: { ids: r.name, mode: 'hosted' } }] : []),
        ...(r.value ? [{ label: 'Default', text: true, icon: 'sync', command: 'use', args: { ids: r.name, mode: 'inherit' } }] : []),
      ],
    });
    // what each busy runner of this computer has now, from the sign it hangs
    const signs = Object.fromEntries((await Promise.all(runners.filter((r) => r.busy && pool.some((c) => c.name === r.name && c.state === 'running')).map(async (r) => [r.name, await signOf(corral, r.name)]))));
    const rows = [
      ...sw.repos.map(rowOf),
      ...runners.map((r) => {
        const mine = here.find((x) => x.name.toLowerCase() === r.name.toLowerCase() || (x.container && r.name.toLowerCase().startsWith(`${x.name.toLowerCase()}-`)));
        const own = mine?.container ? mine.name : r.name; // the commands of Docker take the container, not a runner inside it
        const linux = (r.labels || []).some((l) => l.name.toLowerCase() === 'linux');
        return {
          id: `runner:${r.id}`, tone: !linux ? 'warn' : r.status === 'online' ? (r.busy ? 'info' : 'ok') : 'warn',
          cells: { what: `Runner ${r.name}`, state: r.status === 'online' ? (r.busy ? 'busy' : 'online, idle') : 'offline', detail: `${signs[r.name] ? `${signs[r.name]} · ` : ''}${r.os} · ${(r.labels || []).map((l) => l.name).join(', ')}${mine ? (mine.container ? ' · in a container on this computer' : units[r.name.toLowerCase()]?.on ? ' · on this computer, a service of the system' : ' · on this computer') : ''}${linux ? '' : ' · not Linux: the pipelines cannot run there'}` },
          actions: [
            ...(mine && linux ? [{ label: r.status === 'online' ? 'Logs' : 'Start', text: true, icon: r.status === 'online' ? 'terminal' : 'play', command: 'start', args: { name: own } }] : []),
            ...(mine?.container ? [
              { label: 'Update', text: true, icon: 'refresh', command: 'container', confirm: 'Rebuild the image and restart the runners of this computer? Their registrations and Docker images are kept; a runner that has a job is left alone.' },
              ...(mine.state === 'running' ? [{ label: 'Stop', text: true, icon: 'stop', command: 'stop', args: { name: own } }] : []),
              { label: 'Remove', text: true, icon: 'trash', command: 'drop', args: { name: own }, danger: true, confirm: `Remove ${own}: its container, its volume and its registration in ${o.org}? The Docker images stay for the next runner.` },
            ] : []),
            ...(units[r.name.toLowerCase()] ? [units[r.name.toLowerCase()].on
              ? { label: 'No longer a service', text: true, icon: 'minus', command: 'service', args: { name: r.name, on: 'no' } }
              : { label: 'Start with the computer', text: true, icon: 'play', command: 'service', args: { name: r.name, on: 'yes' } }] : []),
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
      ...(docker ? [{
        id: 'system:parallel', tone: !capacity || (advice && capacity > advice.count) || capacity < wanted ? 'warn' : 'ok',
        cells: { what: 'Runners on this computer', state: `${capacity} of ${wanted}`, detail: `${advice ? `recommended: ${advice.count} (${advice.why})` : 'the power of Docker here is unknown'}${advice && capacity > advice.count ? ' · more than recommended: the jobs may slow each other down' : ''}` },
        actions: [{ label: 'Change', text: true, icon: 'edit', command: 'parallel', fields: [{ id: 'count', label: `Runners on this computer${advice ? ` (recommended: ${advice.count})` : ''}`, type: 'select', value: String(advice?.count || wanted), options: Array.from({ length: MAX_RUNNERS }, (_, i) => ({ value: String(i + 1), label: `${i + 1}${advice?.count === i + 1 ? ' (recommended)' : advice && i + 1 > advice.count ? ' (more than this computer carries well)' : ''}` })) }] }],
      }] : []),
      ...(boot ? [{
        id: 'system:boot', tone: boot.on ? 'ok' : 'warn',
        cells: { what: 'Start with the computer', state: boot.on ? (boot.when === 'boot' ? 'with the system' : 'when your session opens') : 'no', detail: bootDetail(boot) },
        actions: !boot.can || (boot.on && boot.by === 'docker') ? [] : [boot.on
          ? { label: 'Turn off', text: true, icon: 'minus', command: 'service', args: { on: 'no' }, confirm: 'The runners will wait for Docker to be started by hand after the next restart. Nothing stops now.' }
          : { label: 'Turn on', text: true, icon: 'play', command: 'service', args: { on: 'yes' } }],
      }] : []),
      ...(down.length ? [{
        id: 'system:docker-down', tone: 'bad',
        cells: { what: 'Docker of the runner', state: 'does not answer', detail: `${down.join(', ')}: the jobs that start Supabase or run in an image fail there ("Cannot connect to the Docker daemon"); Update starts it again` },
        actions: [{ label: 'Update', text: true, icon: 'refresh', command: 'container', confirm: 'Rebuild the image and restart the runners of this computer? Their registrations and Docker images are kept; a runner that has a job is left alone.' }],
      }] : []),
      ...(shared.length ? [{
        id: 'system:shared', tone: 'warn',
        cells: { what: 'Older container', state: 'jobs share one Docker', detail: `${shared.map((c) => c.name).join(', ')}: two jobs that start a local Supabase at once collide on its ports; Update gives each runner its own Docker` },
        actions: [{ label: 'Update', text: true, icon: 'refresh', command: 'container', confirm: 'Rebuild the runners of this computer, one container each? A runner that has a job is left alone.' }],
      }] : []),
      { id: 'system:gh', tone: admin ? 'ok' : 'warn', cells: { what: 'GitHub CLI', state: scopes === null ? 'not signed in' : admin ? 'can manage the runners' : 'missing the admin:org scope', detail: admin ? '' : 'one click: Authorize, then follow the terminal' }, actions: admin ? [] : [{ label: 'Authorize', text: true, icon: 'key', command: 'authorize' }] },
      { id: 'system:here', tone: docker ? 'ok' : 'warn', cells: { what: 'This computer', state: docker ? 'Docker ready' : 'no Docker', detail: docker ? `${corral.os.platform} ${corral.os.arch}` : 'the jobs that run in an image or start Supabase need Docker on the runner' }, actions: docker ? [] : [{ label: 'Install Docker', text: true, icon: 'download', command: 'docker' }] },
    ];
    const none = online.length ? '' : ' No runner "corral" is online: the jobs will wait until one starts.';
    return {
      view: {
        kind: 'table', icon: 'server', title: 'CI runners', viewKey: 'status', repo, select: true,
        notes: [`${online.length} runner(s) "corral" online`, `${onLocal.length} of ${sw.repos.length} repositories on your runners`, sw.cached ? `repositories read ${ago(sw.at)}` : 'repositories read now'],
        columns: [{ id: 'what', label: 'Repository or machine' }, { id: 'state', label: 'Runs on', state: true }, { id: 'detail', label: 'Detail' }],
        rows,
        problems: [...(left.length ? [`CORRAL_RUNS_ON is missing on ${left.map((r) => r.name).join(', ')}: ${left.length === 1 ? 'this private repository runs' : 'these private repositories run'} on GitHub machines, while the others run on yours (created after the switch, or the variable was removed).`] : []), ...(unread.length ? [`Where these run is unknown, their variable cannot be read: ${unread.map((r) => r.name).join(', ')}`] : []), ...(ignored.length ? [`On GitHub machines whatever this switch says, because the file names one itself: ${ignored.map((r) => `${r.name} (${fixed[r.name].join(', ')})`).join(' · ')}. Write runs-on: \${{ fromJSON(vars.CORRAL_RUNS_ON || '"ubuntu-latest"') }} there`] : []), ...(refused.length ? [`GitHub refused to start the last pipeline of ${refused.map((r) => r.name).join(', ')}: an account payment or a spending limit (Billing & plans). Your own runners need neither.`] : []), ...(list ? (full ? [`Every runner is busy (${busy}/${online.length}): the next jobs wait.${capacity < target ? ` This computer can have ${target}: add runners below.` : ' This computer is at its recommended number: install a runner on another computer, or send some repositories to GitHub machines.'}`] : []) : [scopes === null ? 'The GitHub CLI is not signed in: gh auth login, then Authorize' : `The runners of ${o.org} cannot be read: Authorize (admin:org), with an account that administers ${o.org}`])],
        actions: [
          ...(left.length ? [{ label: `Without the variable: my runners (${left.length})`, icon: 'server', kind: 'primary', command: 'use', args: { ids: left.map((r) => r.name).join(','), mode: 'local', rerun: 'yes' }, confirm: `Run ${left.map((r) => r.name).join(', ')} on your runners like the other private repositories, and start again what GitHub refused?${none}` }] : []),
          ...(refused.length ? [{ label: `Refused by GitHub: my runners (${refused.length})`, icon: 'server', kind: 'primary', command: 'use', args: { ids: refused.map((r) => r.name).join(','), mode: 'local', rerun: 'yes' }, confirm: `Run ${refused.map((r) => r.name).join(', ')} on your runners from now on, and start again the pipeline GitHub refused?${none}` }] : []),
          ...(docker && capacity < target && (capacity || online.length) ? [{ label: `Add runners (${capacity} → ${target})`, icon: 'plus', kind: 'primary', command: 'parallel', args: { count: String(target) } }] : []),
          ...(boot && !boot.on && boot.can ? [{ label: 'Start with the computer', icon: 'play', command: 'service', args: { on: 'yes' } }] : []),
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
          { label: 'Read the repositories again', icon: 'sync', command: 'status', args: { fresh: 'yes' }, title: 'Two calls to the forge per repository. By itself: every five minutes, and at once for a repository that joined the fleet' },
          ...sections('status'),
        ],
        foot: 'The switch is the variable CORRAL_RUNS_ON of each repository, read by the pipelines Corral generates: nothing to regenerate. GitHub gives each waiting job to the first runner that is free, on this computer or another: on a second computer, open this screen and choose Install a runner here. Default: the private repositories. A pull request from a fork always runs on GitHub machines.',
      },
    };
  },

  /**
   * What runs now and what waits. One line per runner, with the repository and the pipeline that have it; the jobs on
   * GitHub machines; then the queue of your runners, the oldest first, and why each one waits.
   */
  async activity(_args, corral) {
    const o = await orgOf(corral);
    // an order cut short (Corral closed): the pipelines cancelled for it start again
    const cut = await corral.storage.get('requeue').catch(() => null);
    const again = cut?.list?.length && Date.now() - cut.at > 120000 ? await startAgain(corral, o, cut.list) : [];
    const [{ running, waiting, unread }, listed, here] = await Promise.all([jobsNow(corral, o), runnersOfOrg(corral, o), containersHere(corral)]);
    const auto = (await corral.storage.get('skipMerged').catch(() => null)) === true;
    let merged = await mergedRuns(corral, o, waiting), skipped = [];
    if (auto && merged.size) {
      // by itself, only what has not started
      const list = [...new Map(waiting.filter((j) => merged.has(j.run) && !j.started).map((j) => [j.run, j])).values()];
      const failed = await cancelRuns(corral, o, list);
      if (failed.length) await corral.out(`not skipped: ${failed.join(', ')}`, 'warn');
      else { skipped = list; const gone = new Set(list.map((j) => j.run)); waiting.splice(0, waiting.length, ...waiting.filter((j) => !gone.has(j.run))); merged = new Set([...merged].filter((k) => !gone.has(k))); }
    }
    const runners = listed || [];
    const mine = new Set(here.map((c) => c.name.toLowerCase()));
    const of = (r) => running.find((j) => j.runner.toLowerCase() === r.name.toLowerCase());
    const row = (j, id, tone, group, where, since) => ({
      id, tone, url: j.url,
      ...(j.status === 'queued' && merged.has(j.run) ? { actions: [{ label: 'Skip', icon: 'x', command: 'skip', args: { run: j.run }, confirm: `The branch ${j.branch} is already merged. Cancel this pipeline (all its jobs)?${j.started ? ' One of its jobs is running: it is stopped.' : ''}` }] } : {}), facets: { group, repo: j.repo },
      cells: { where, repo: j.repo, pipeline: { text: `${j.pipeline} · ${j.job}`, sub: [j.status === 'queued' && merged.has(j.run) ? 'branch already merged' : '', j.branch, j.title].filter(Boolean).join(' · ') }, since },
    });
    const shown = new Set();
    const lines = runners.slice().sort((a, b) => a.name.localeCompare(b.name)).map((r) => {
      const j = of(r);
      const where = { text: r.name, sub: mine.has(r.name.toLowerCase()) ? 'this computer' : r.os };
      if (j) { shown.add(j.id); return row(j, `runner:${r.id}`, 'info', 'Your runners', where, `${minutes(j.at)}`); }
      const state = r.status !== 'online' ? 'offline' : r.busy ? 'busy: a job that just started or ends' : 'free';
      return { id: `runner:${r.id}`, tone: r.status !== 'online' ? 'warn' : 'ok', facets: { group: 'Your runners', repo: '' }, cells: { where, repo: '', pipeline: { text: state, tone: r.status !== 'online' ? 'warn' : r.busy ? 'info' : 'ok' }, since: '' } };
    });
    const own = waiting.filter((j) => selfHosted(j.labels));
    const why = (j) => {
      const able = runners.filter((r) => takes(r, j.labels));
      if (!listed) return 'waits for a runner';
      if (!able.length) return `no runner has the labels ${j.labels.join(', ')}`;
      const up = able.filter((r) => r.status === 'online');
      return !up.length ? 'every runner is offline' : up.every((r) => r.busy) ? 'every runner is busy' : 'a runner is free: GitHub is about to give it, or its group does not allow this repository';
    };
    const rows = [
      ...lines,
      ...running.filter((j) => !shown.has(j.id) && selfHosted(j.labels)).map((j) => row(j, `job:${j.id}`, 'info', 'Your runners', { text: j.runner || 'a runner', sub: 'not in the list of the organization' }, minutes(j.at))),
      ...own.map((j, i) => ({ ...row(j, `job:${j.id}`, 'warn', 'Waiting for your runners', { text: `n° ${i + 1}`, sub: why(j) }, `waits ${minutes(j.at)}`), move: j.run, held: j.held })),
      ...running.filter((j) => !shown.has(j.id) && !selfHosted(j.labels)).map((j) => row(j, `job:${j.id}`, 'info', 'GitHub machines', { text: j.labels.join(', ') || 'GitHub' }, minutes(j.at))),
      ...waiting.filter((j) => !selfHosted(j.labels)).map((j) => row(j, `job:${j.id}`, 'warn', 'Waiting for GitHub machines', { text: j.labels.join(', ') || 'GitHub' }, `waits ${minutes(j.at)}`)),
    ];
    const online = runners.filter((r) => r.status === 'online');
    const busy = online.filter((r) => r.busy).length;
    const repos = [...new Set([...running, ...waiting].map((j) => j.repo))].sort();
    await corral.out(`${busy} of ${online.length} runner(s) busy, ${running.length} job(s) running, ${own.length} waiting for your runners`, own.length ? 'warn' : 'ok');
    return {
      view: {
        kind: 'table', icon: 'server', title: 'Activity of the runners', viewKey: 'activity', group: 'group', labels: false, reorder: { command: 'order', place: 'where' }, every: 120, again: { command: 'activity' },
        notes: [`${busy} of ${online.length} runner(s) busy`, `${running.length} job(s) running`, `${own.length} in the queue${skipped.length ? `, ${skipped.length} skipped: branch merged` : ''}`],
        columns: [{ id: 'where', label: 'Runner or place in the queue', width: 26 }, { id: 'repo', label: 'Repository', width: 18 }, { id: 'pipeline', label: 'Pipeline · job', width: 42 }, { id: 'since', label: 'Since', width: 14 }],
        filters: [{ id: 'repo', label: 'Repository', options: repos.map((r) => ({ value: r, label: r })) }],
        rows,
        problems: [
          ...(listed ? [] : [`The runners of ${o.org} cannot be read: Authorize (admin:org). The jobs are shown without them.`]),
          ...(again.length ? [`cancelled to change the order and not started again: ${again.map((x) => `${x.name} (${x.why})`).join(', ')}: start them from the runs of their repository`] : []),
          ...(own.length && listed && !online.length ? [`${own.length} job(s) wait and no runner is online: start one from Settings.`] : []),
          ...(unread.length ? [`not read: ${unread.slice(0, 5).join(', ')}${unread.length > 5 ? ` and ${unread.length - 5} more` : ''}`] : []),
        ],
        actions: [...sections('activity'),
          ...(merged.size ? [{ label: `Skip the merged ones (${merged.size})`, icon: 'x', command: 'skip', args: { run: 'all' }, confirm: `${merged.size} waiting pipeline(s) belong to branches that are already merged: cancel them, so that the runners go on with the others?${waiting.some((j) => merged.has(j.run) && j.started) ? ' Some have begun: the job that runs is stopped.' : ''}` }] : []),
          { label: auto ? 'Merged ones: skipped by themselves' : 'Skip the merged ones by themselves', icon: auto ? 'check' : 'history', command: 'skip', args: { auto: auto ? 'no' : 'yes' }, title: 'Each time this screen is read, the pipelines that wait and have not started are cancelled when their branch is merged' },
          { label: 'Refresh', icon: 'refresh', command: 'activity' }],
        foot: 'Drag a waiting job to change the order. GitHub gives a waiting job to the first free runner that has its labels, the oldest job first as a rule, and has no priority: to let a job pass, Corral cancels the waiting pipelines that must go after it and starts them again at once, in the order chosen. A pipeline that has started is never touched. The order is the one to expect, not a promise. A job whose earlier steps are not done is not in the queue yet. Read again every two minutes while this tab is in view; reading costs two calls to the forge per repository, and one per pipeline that is not finished.',
      },
    };
  },

  /** The waiting pipelines of merged branches: one (`run`), all of them (`run: all`), or by themselves from now on (`auto`). */
  async skip({ run = '', auto = '' }, corral) {
    const o = await orgOf(corral);
    if (auto) { await corral.storage.set('skipMerged', auto === 'yes'); await corral.out(auto === 'yes' ? 'The pipelines of merged branches are skipped while they wait, each time this screen is read.' : 'The pipelines of merged branches are left in the queue.', 'ok'); return module.exports.activity({}, corral); }
    // read again: a branch may have been used again since the screen was drawn
    const { waiting } = await jobsNow(corral, o); const merged = await mergedRuns(corral, o, waiting);
    const list = [...new Map(waiting.filter((j) => merged.has(j.run) && (run === 'all' || j.run === run)).map((j) => [j.run, j])).values()];
    if (!list.length) { await corral.out('Nothing to skip: no waiting pipeline of a merged branch.', 'dim'); return module.exports.activity({}, corral); }
    const failed = await cancelRuns(corral, o, list);
    await corral.out(`${list.length - failed.length} pipeline(s) skipped`, 'ok');
    if (failed.length) await corral.out(`not skipped: ${failed.join(', ')}`, 'warn');
    return module.exports.activity({}, corral);
  },

  /** The order of the queue: `order`, keys repository/run from the first to the last. */
  async order({ order = '' }, corral) {
    const o = await orgOf(corral);
    const wanted = String(order).split(',').map((x) => x.trim()).filter((x) => /^[\w.-]+\/\d+$/.test(x));
    if (!wanted.length) throw new Error('order: the waiting pipelines, repository/run, separated by commas.');
    const plan = requeuePlan(wanted, queueOf((await jobsNow(corral, o)).waiting));
    if (!plan.length) { await corral.out('The queue is already in this order.', 'dim'); return module.exports.activity({}, corral); }
    const named = plan.map((x) => ({ run: x.run, name: `${x.repo} · ${x.pipeline}${x.branch ? ` (${x.branch})` : ''}` }));
    if (!await corral.confirm(`Put ${plan.length} waiting pipeline(s) back in the queue?`, `GitHub has no priority: these go after the others by being cancelled, then started again at once, in this order:\n\n${named.slice(0, 15).map((x, i) => `${i + 1}. ${x.name}`).join('\n')}${named.length > 15 ? `\n… and ${named.length - 15} more` : ''}\n\nThey have not started; the jobs they already passed are kept. Their checks show as cancelled for a moment, and an approval already given for a deployment is asked again.`)) return module.exports.activity({}, corral);
    const cancelled = [], left = [];
    // written first: what is cancelled is always started again, even if Corral closes here
    for (const x of named) {
      const [repo, id] = x.run.split('/'); const at = `repos/${o.org}/${repo}/actions/runs/${id}`;
      const jobs = json(await api(corral, o, `${at}/jobs?per_page=100`))?.jobs;
      if (!jobs || jobs.some((j) => j.status === 'in_progress') || !jobs.some((j) => j.status === 'queued')) { left.push(`${x.name}: started meanwhile`); continue; }
      await corral.storage.set('requeue', { at: Date.now(), list: [...cancelled, x] });
      const r = await api(corral, o, `${at}/cancel`, { method: 'POST' });
      if (r.code) { left.push(`${x.name}: ${why(r)}`); await corral.storage.set('requeue', cancelled.length ? { at: Date.now(), list: cancelled } : null); continue; }
      cancelled.push(x);
    }
    await corral.out(`${cancelled.length} pipeline(s) leave the queue`, 'info');
    // GitHub takes a moment to end a pipeline, and starts only an ended one again
    await pool(cancelled, 6, async (x) => { const [repo, id] = x.run.split('/'); for (let i = 0; i < 45; i++) { if (json(await api(corral, o, `repos/${o.org}/${repo}/actions/runs/${id}`))?.status === 'completed') return; await sleep(module.exports.PAUSE); } });
    const failed = await startAgain(corral, o, cancelled, module.exports.PAUSE);
    if (left.length) await corral.out(`left in place: ${left.join(', ')}`, 'warn');
    if (failed.length) await corral.out(`not started again: ${failed.map((x) => `${x.name} (${x.why})`).join(', ')}. Start them from the runs of their repository.`, 'bad');
    const next = await module.exports.activity({}, corral);
    if (failed.length) next.view.problems.unshift(`cancelled and not started again: ${failed.map((x) => x.name).join(', ')}: start them from the runs of their repository`);
    return next;
  },

  /**
   * mode: local (your runners), hosted (GitHub machines, set), inherit (the setting removed: GitHub machines by default).
   * Which repositories: ids (a selection, comma-separated), target (one repository, from its pipelines screen), or
   * scope: private (default) or all. A scope never changes a repository set by hand to GitHub machines.
   */
  async use({ target = '', ids = '', scope = '', mode = 'local', rerun = '' }, corral) {
    const o = await orgOf(corral);
    if (!['local', 'hosted', 'inherit'].includes(mode)) throw new Error('mode: local, hosted or inherit.');
    const named = String(ids || (target && target !== 'org' ? target : '')).split(',').map((x) => x.trim()).filter((x) => x && !x.includes(':'));
    const sw = await switchOf(corral, o, { verify: named });
    let list;
    if (named.length) list = sw.repos.filter((r) => named.includes(r.name));
    else {
      const all = scope === 'all' || (target === 'org' && scope === 'all');
      list = sw.repos.filter((r) => (all || r.private) && !(mode === 'local' && r.value === HOSTED));
      if (mode !== 'local') list = list.filter((r) => r.value === LOCAL);
    }
    if (!named.length) await corral.storage.set('private', mode === 'local' ? 'local' : 'hosted').catch(() => {});
    if (!list.length) { await corral.out('No repository to change.', 'dim'); return module.exports.status({}, corral); }
    const done = [], failed = [];
    for (const r of list) {
      const x = mode === 'inherit'
        ? await sh(corral, 'gh', ['variable', 'delete', 'CORRAL_RUNS_ON', '-R', `${o.org}/${r.name}`])
        : await sh(corral, 'gh', ['variable', 'set', 'CORRAL_RUNS_ON', '-R', `${o.org}/${r.name}`, '--body', mode === 'local' ? LOCAL : HOSTED]);
      // said done only when the forge holds it: a variable written is read back
      const ok = mode === 'inherit' ? x.code === 0 || /not found|404/i.test(why(x)) : x.code === 0 && await holds(corral, o, r.name, mode === 'local' ? LOCAL : HOSTED);
      (ok ? done : failed).push(r.name);
    }
    // a variable of the organization reaches no private repository on the free plan: the repositories carry the switch
    if (sw.org) await sh(corral, 'gh', ['variable', 'delete', 'CORRAL_RUNS_ON', '--org', o.org]);
    // the pipelines GitHub refused start again: the runner of a job is read when it starts
    if (rerun === 'yes' && mode === 'local') for (const r of list.filter((x) => x.refused && done.includes(x.name))) {
      const x = await api(corral, o, `repos/${o.org}/${r.name}/actions/runs/${r.refused.id}/rerun`, { method: 'POST' });
      await corral.out(x.code ? `${r.name}: the pipeline did not start again (${why(x)}): start it from its Pipelines screen` : `${r.name}: pipeline started again (${r.refused.title})`, x.code ? 'warn' : 'ok');
    }
    await remember(corral, Object.fromEntries(done.map((n) => [n, mode === 'inherit' ? '' : mode === 'local' ? LOCAL : HOSTED])));
    if (failed.length) await corral.out(`not changed: ${failed.join(', ')}`, 'warn');
    if (done.length) await corral.out(`${done.join(', ')}: ${mode === 'local' ? 'your runners' : 'GitHub machines'}`, 'ok');
    return module.exports.status({ repo: named.length === 1 ? named[0] : '' }, corral);
  },

  /**
   * The runners of this computer start with it, Corral open or not. Without a name: those in containers, so Docker.
   * With the name of a runner without a container (Linux): its own systemd service.
   */
  async service({ name = '', on = 'yes' }, corral) {
    const yes = on !== 'no';
    if (name) {
      const r = (await installedHere(corral)).find((x) => x.name.toLowerCase() === String(name).toLowerCase() && x.dir);
      if (!r || corral.os.platform !== 'linux') throw new Error(`${name}: only a runner installed on Linux without a container becomes a service of its own.`);
      const lines = service.unitLines(r.dir, yes, path.join(__dirname, 'docker'));
      if (yes && !await corral.confirm(`Make ${r.name} a service of this computer?`, `It starts with the system, before anyone signs in, and runs as you. If its window is open, close it first: a runner runs once. A terminal opens and asks for the password of the administrator:\n\n${lines.join('\n')}`)) return module.exports.status({}, corral);
      await corral.terminal(`service ${r.name}`, lines);
      await corral.out('Follow the terminal, then Refresh.', 'info');
      return;
    }
    // a container stopped by hand is not started again by Docker: turning it on brings it back
    if (yes) for (const c of await containersHere(corral)) {
      await sh(corral, 'docker', ['update', '--restart', 'unless-stopped', c.name]);
      if (c.state !== 'running') await sh(corral, 'docker', ['start', c.name]);
    }
    const r = await service.set(corral, yes);
    if (r.failed) await corral.out(r.failed, 'warn');
    else if (r.terminal) {
      await corral.terminal('Docker with the computer', r.terminal);
      await corral.out(`${r.text}, once the terminal has the password of the administrator; then Refresh.`, 'info');
      return;
    } else await corral.out(r.text, 'ok');
    return module.exports.status({}, corral);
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
    // already a service: a second copy would be refused by GitHub, so the window shows the log of the first
    const unit = corral.os.platform === 'linux' ? await service.unitOf(corral, r.dir) : { on: false };
    if (unit.on || unit.active) {
      const dir = service.quoted(r.dir);
      await corral.terminal(`runner ${r.name}`, [`systemctl is-active --quiet ${unit.unit} || sudo systemctl start ${unit.unit}`, `{ tail -n 0 -F ${dir}/.sign 2>/dev/null & }; journalctl -u ${unit.unit} -n 80 -f`], { window: true });
      await corral.out(`${r.name}: a service of this computer; the window shows its log, closing it does not stop the runner.`, 'info');
      return;
    }
    const win = corral.os.platform === 'win32';
    // the sign of the job of the moment (docker/job-sign.sh) goes to this window too; without it the runner works the same
    const sign = win ? '' : ` && cp "${path.join(__dirname, 'docker')}"/job-*.sh . && : > .sign && { tail -n 0 -F .sign 2>/dev/null & } && export CORRAL_SIGN_DIR="$PWD" ACTIONS_RUNNER_HOOK_JOB_STARTED="$PWD/job-started.sh" ACTIONS_RUNNER_HOOK_JOB_COMPLETED="$PWD/job-completed.sh"`;
    await corral.terminal(`runner ${r.name}`, [`cd "${r.dir}"${sign}`, win ? '.\\run.cmd' : './run.sh'], { window: true });
    await corral.out(`${r.name}: started in its window (closing the window stops it).`, 'info');
  },

  /**
   * The Linux runners in containers of Docker (the pipelines are written for Linux), as many as chosen or recommended,
   * each with its own Docker daemon, so that two jobs never meet on a port or a container name; restarted by Docker with
   * the computer. Run again, it rebuilds them (Update); one that has a job is left as it is.
   */
  async container(_args, corral) {
    const o = await orgOf(corral);
    const docker = await corral.exec('docker', ['info', '--format', '{{.OSType}}'], { timeout: 20000 }).catch(() => ({ code: 1, stdout: '' }));
    if (docker.code || !/linux/i.test(docker.stdout)) { await corral.out('Docker (with Linux containers) is needed: Install Docker, start it, then Install a runner here again.', 'warn'); return module.exports.status({}, corral); }
    const name = await nameOf(corral);
    const advice = recommend((await machineOf(corral)) || undefined);
    const wanted = await wantedOf(corral, advice);
    const existing = await containersHere(corral);
    const others = existing.filter((c) => !inPool(c.name, name));
    const mine = existing.filter((c) => inPool(c.name, name));
    if (!mine.length && !await corral.confirm(`Install ${wanted} Linux runner(s) of ${o.org} in containers on this computer (${name})?`, `${advice ? `Recommended here: ${advice.count} (${advice.why}). The number can be changed at any time.\n\n` : ''}The pipelines are written for Linux, so each runner lives in a Linux container of Docker, with its own Docker daemon for the jobs that need one (privileged container) and its images kept between runs. The official runner is downloaded inside it and checked against its SHA-256. It executes the jobs of your repositories: use a computer you trust.${others.length ? `\n\nReplaced and removed (container and runner): ${others.map((c) => c.name).join(', ')}` : ''}`)) return module.exports.status({}, corral);
    const token = await tokenOf(corral, o);
    if (!token) { await corral.out('No registration token: Authorize gh (admin:org) first.', 'warn'); return module.exports.status({}, corral); }
    const runners = await runnersOfOrg(corral, o);
    if (existing.length && !runners) { await corral.out('The runners of the organization cannot be read, so whether they have a job is unknown: nothing changed. Authorize gh first.', 'warn'); return module.exports.status({}, corral); }
    const image = await buildImage(corral);
    // the older runners of this computer (another name, from an earlier install) go: container, volume, registration
    const kept = [];
    for (const c of others) {
      if (await release(corral, o, runnersIn(runners || [], c.name))) await dropContainer(corral, o, c.name); else kept.push(c.name);
    }
    // each one is replaced: stopped gently (the runner closes its session with GitHub), its registration kept
    for (const c of await poolOf(corral, mine)) {
      // read again just before: a job may have started during the build
      const list = runnersIn((await runnersOfOrg(corral, o)) || [{ name: c.name, busy: true }], c.name);
      if (list.some((r) => r.busy)) { kept.push(c.name); continue; }
      await sh(corral, 'docker', ['stop', '-t', '30', c.name], { timeout: 60000 });
      await sh(corral, 'docker', ['rm', '-f', c.name]);
      // an older container held several runners: its first one stays, the others become containers of their own
      if (c.slots > 1) await release(corral, o, list.filter((r) => /-\d+$/.test(r.name.slice(c.name.length)) && !r.name.endsWith('-1')));
      await createContainer(corral, o, { name: c.name, image, token, images: c.name === name ? IMAGES : `${c.name}-docker` });
      await corral.out(`${c.name}: rebuilt and restarted`, 'ok');
    }
    if (kept.length) await corral.out(`${kept.join(', ')}: a job is running there, left as it is; Update again when it is done.`, 'warn');
    const r = await scale(corral, o, wanted, { image, token });
    if (!mine.length) {
      const b = await service.stateOf(corral);
      if (!b.on && b.can && await corral.confirm('Start the runners with this computer?', `Ready ${b.when === 'boot' ? 'as soon as the system starts, before anyone signs in' : `when your session opens (${b.engine} does not run without one)`}, whether Corral is open or not. It can be changed at any time.`)) {
        const x = await service.set(corral, true);
        if (x.terminal) await corral.terminal('Docker with the computer', x.terminal);
        await corral.out(x.failed || x.text, x.failed ? 'warn' : 'ok');
      }
    }
    if (!mine.length) await corral.terminal(`runner ${name}`, [`docker logs -f --tail 80 ${name}`], { window: true });
    await corral.out(`${r.have} runner(s) on this computer; they take a job as soon as they are online (Logs on their line).`, 'ok');
    return module.exports.status({}, corral);
  },

  /** How many runners on this computer, applied at once: the missing ones are added, the ones too many removed when idle. */
  async parallel({ count = '' }, corral) {
    const o = await orgOf(corral);
    const machine = await machineOf(corral);
    if (!machine) { await corral.out('Docker does not answer: start it (or Install Docker), then try again.', 'warn'); return module.exports.status({}, corral); }
    const advice = recommend(machine);
    const n = Math.min(MAX_RUNNERS, Math.max(1, parseInt(count, 10) || advice.count));
    const base = await nameOf(corral);
    const pool = await poolOf(corral, (await containersHere(corral)).filter((c) => inPool(c.name, base)));
    const have = pool.reduce((x, c) => x + c.slots, 0);
    if (!have) { await corral.storage.set('parallel', n); return module.exports.container({}, corral); }
    const detail = n > have
      ? `Each one is a Linux container of Docker (privileged) with its own Docker daemon and its own images: count several GB of disk each, and a slower first job while it downloads them. The runners that work are not touched.${n > advice.count ? `\n\nMore than recommended for this computer (${advice.count}: ${advice.why}): the jobs may slow each other down or run out of memory.` : ''}`
      : 'The last ones are removed: container, volumes and registration in the organization. A runner that has a job is left alone.';
    if (n !== have && !await corral.confirm(`${n} runner(s) on this computer instead of ${have}?`, detail)) return module.exports.status({}, corral);
    await corral.storage.set('parallel', n);
    const r = await scale(corral, o, n);
    if (r.busy.length) await corral.out(`${r.busy.join(', ')}: a job is running there; choose the number again when it is done.`, 'warn');
    if (n < r.have && !r.busy.length) await corral.out('An older container holds several runners: Update first, then choose the number again.', 'warn');
    await corral.out(`${r.have} runner(s) on this computer`, 'ok');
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
    // the name of the pool is forgotten only with its last container
    if ((await corral.storage.get('name').catch(() => null)) === name && !(await containersHere(corral)).some((c) => c.name !== name && inPool(c.name, name))) await corral.storage.set('name', null).catch(() => {});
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
    if (await corral.confirm(`Start ${name} with this computer?`, 'As a service of the system: ready before anyone signs in, whether Corral is open or not. A terminal asks for the password of the administrator. Otherwise it runs in a window you keep open.')) {
      await corral.terminal(`service ${name}`, service.unitLines(dir, true, path.join(__dirname, 'docker')));
      await corral.out(`Runner ${name} registered for ${o.org} (label ${LABEL}); follow the terminal, then Refresh.`, 'ok');
      return;
    }
    await module.exports.start({ name, dir }, corral);
    await corral.out(`Runner ${name} registered for ${o.org} (label ${LABEL}) and started in its window: keep it open while it works.`, 'ok');
    return module.exports.status({}, corral);
  },
};
