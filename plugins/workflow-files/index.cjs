'use strict';
/**
 * The workflow files of a repository beside what its forge has registered: which files are on the default branch, which
 * ones the forge really reads, which registered workflows have no file any more and stay listed because of their runs.
 * Deletes files (pull request, or commit on the default branch) and the runs of a workflow.
 *
 * The files are read and deleted with git, from origin, never in the working folder: the same on every forge. The
 * registered workflows and the runs go through Corral's forge client (GitHub, GitLab, Gitea, Forgejo). A run in progress
 * is never deleted; runs are deleted only once the files left. Everything is confirmed, with the exact list.
 */
const BUDGET_MS = 8 * 60 * 1000; // a command of a plugin has ten minutes: a long deletion stops before and says what is left
const PAGES = 50; // of 100 runs, for a deletion
const SAMPLE = 5; // of 100 runs, for the table, on the forges that do not count the runs of a workflow
const DIRS = ['.github/workflows', '.gitea/workflows', '.forgejo/workflows'];
const LIMIT = 200000; // what Corral keeps of the output of a program
const YAML = /\.ya?ml$/i;
const base = (p) => String(p).split('@')[0].split('/').pop();
const ids = (a) => String(a || '').split(',').map((x) => x.trim()).filter(Boolean);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const ago = (iso) => { const d = (Date.now() - Date.parse(iso)) / 86400000; return Number.isNaN(d) ? '' : d < 1 ? 'today' : `${Math.round(d)} d ago`; };

// ---- git ------------------------------------------------------------------------------------------------------------
async function git(corral, w, args, { ok = [0], ...opts } = {}) {
  const r = await corral.exec('git', ['-c', 'core.quotepath=false', ...args], { cwd: w.dir, timeout: 120000, ...opts });
  if (!ok.includes(r.code)) throw new Error(`git ${args[0]}: ${(r.stderr || r.stdout || `code ${r.code}`).trim().split('\n').slice(-3).join(' · ')}`);
  return r.stdout || '';
}

/** Where a repository lives, and its default branch as the forge says it. */
async function where(corral, repo) {
  if (!corral.forge) throw new Error('This plugin needs a newer Corral (the forge API, permission forge): update Corral.');
  if (!repo) throw new Error('Choose a repository.');
  const r = (await corral.fleet()).find((x) => x.name === repo);
  if (!r?.cloned) throw new Error(`${repo}: not cloned.`);
  const info = await corral.forge.info(repo);
  const branch = (await corral.forge.call(repo, '/'))?.default_branch;
  if (!branch || /^-|[\s:~^?*[\\]|\.\./.test(branch)) throw new Error(`${repo}: the forge gives no default branch.`);
  return { repo, dir: r.dir, kind: info.kind, label: info.label, host: info.host, slug: `${info.org}/${info.repo}`, web: info.web, branch, ref: `refs/remotes/origin/${branch}` };
}

/** The pipeline files of a commit, whatever the forge they are for. */
const isCi = (p) => (YAML.test(p) && (DIRS.some((d) => p.startsWith(`${d}/`) && !p.slice(d.length + 1).includes('/')) || p.startsWith('.gitlab/'))) || p === '.gitlab-ci.yml';
async function filesOf(corral, w, ref) {
  return (await git(corral, w, ['ls-tree', '-r', '--name-only', ref, '--', ...DIRS, '.gitlab-ci.yml', '.gitlab'])).split('\n').filter(isCi);
}

/** The files this forge reads: Gitea and Forgejo take the first folder that exists, and ignore the others. */
function readBy(kind, files) {
  if (kind === 'gitlab') return files.filter((f) => f.startsWith('.gitlab'));
  const order = { gitea: ['.gitea/workflows', '.github/workflows'], forgejo: ['.forgejo/workflows', '.gitea/workflows', '.github/workflows'] }[kind] || ['.github/workflows'];
  const dir = order.find((d) => files.some((f) => f.startsWith(`${d}/`)));
  return dir ? files.filter((f) => f.startsWith(`${dir}/`)) : [];
}

/** Which file calls which (reusable workflows, GitLab includes), and which ones Corral writes. */
async function links(corral, w, files) {
  const calls = {}; const managed = new Set();
  if (!files.length) return { calls, managed };
  const out = await git(corral, w, ['grep', '-nE', 'workflows/[^ ]+\\.ya?ml|\\.gitlab/|Managed by Corral|corral-pipeline v', w.ref, '--', ...files], { ok: [0, 1] });
  for (const line of out.split('\n')) {
    const m = line.startsWith(`${w.ref}:`) && /^(.+?):\d+:(.*)$/.exec(line.slice(w.ref.length + 1));
    if (!m) continue;
    const [, from, raw] = m;
    if (/^\s*#.*(Managed by Corral|corral-pipeline v)/.test(raw)) managed.add(from);
    const text = raw.replace(/^\s*#.*|\s#.*/g, '');
    for (const f of files) if (f !== from && text.includes(f) && (f.startsWith('.gitlab/') || /\buses:/.test(text))) (calls[f] ||= new Set()).add(from);
  }
  return { calls, managed };
}

/** The branches, other than the default one, where a file still is. */
async function elsewhere(corral, w, paths) {
  const places = (p) => (w.kind === 'github' || w.kind === 'gitlab' ? [p] : DIRS.map((d) => `${d}/${base(p)}`));
  const found = {};
  if (!paths.length) return found;
  const refs = (await git(corral, w, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'])).split('\n').filter((r) => r && r !== w.ref && !r.endsWith('/HEAD')).slice(0, 500);
  for (const p of paths) {
    if (!refs.length || /[\n\r]/.test(p)) continue;
    // one answer per line, in the order asked: "blob", or "... missing"
    const out = (await git(corral, w, ['cat-file', '--batch-check=%(objecttype)'], { input: `${refs.flatMap((r) => places(p).map((x) => `${r}:${x}`)).join('\n')}\n` })).split('\n');
    const each = places(p).length;
    const on = refs.filter((r, i) => out.slice(i * each, (i + 1) * each).includes('blob')).map((r) => r.replace('refs/remotes/origin/', ''));
    if (on.length) found[p] = on;
  }
  return found;
}

// ---- forge ----------------------------------------------------------------------------------------------------------
async function pages(corral, w, route, max, take = () => true) {
  const seen = new Map(); let more = false;
  for (let page = 1; ; page++) {
    if (page > max) { more = true; break; }
    const list = (await corral.forge.call(w.repo, `${route}?per_page=100&page=${page}`))?.workflow_runs || [];
    const fresh = list.filter((r) => !seen.has(String(r.id)));
    if (!fresh.length) break;
    for (const r of fresh) seen.set(String(r.id), r);
  }
  return { runs: [...seen.values()].filter(take), more };
}

/** What the forge has: [{ path, name, id, state, runs, more, last }]. */
async function registered(corral, w, readDir, files) {
  const list = [];
  for (let page = 1; page <= 10; page++) {
    const got = (await corral.forge.call(w.repo, `/actions/workflows?per_page=100&page=${page}`))?.workflows || [];
    const fresh = got.filter((x) => !list.some((y) => y.id === String(x.id)));
    list.push(...fresh.map((x) => ({ id: String(x.id), name: x.name || base(x.path), path: x.path, state: x.state || 'active', runs: 0, more: false, last: null })));
    if (w.kind !== 'github' || got.length < 100 || !fresh.length) break;
  }
  if (w.kind === 'github') {
    await pool(list, 4, async (x) => {
      const r = await corral.forge.call(w.repo, `/actions/workflows/${x.id}/runs?per_page=1`);
      x.runs = r?.total_count ?? 0; x.last = r?.workflow_runs?.[0] || null;
    });
    return list;
  }
  const { runs, more } = await pages(corral, w, '/actions/runs', SAMPLE);
  for (const r of runs) {
    const file = w.kind === 'gitlab' ? '.gitlab-ci.yml' : base(r.path || r.name || '');
    if (!file) continue;
    let x = list.find((y) => base(y.path) === file);
    // a run says the name of the file, not its folder: the one that is read, else any other that has it
    if (!x) list.push(x = { id: file, name: file.replace(YAML, ''), path: files.find((f) => f === `${readDir}/${file}`) || files.find((f) => base(f) === file) || `${readDir}/${file}`, state: 'active', runs: 0, last: null });
    x.runs++; x.more = more; x.last ||= r;
  }
  return list;
}

/** The runs of one workflow, checked one by one: another workflow's run is never taken. */
function runsOf(corral, w, x) {
  if (w.kind === 'github') return pages(corral, w, `/actions/workflows/${x.id}/runs`, PAGES, (r) => String(r.workflow_id) === x.id);
  return pages(corral, w, '/actions/runs', PAGES, w.kind === 'gitlab' ? undefined : (r) => base(r.path || '') === base(x.path));
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

async function deleteRuns(corral, w, runs, started) {
  const errors = []; let done = 0; let stop = '';
  await pool(runs, 4, async (r) => {
    if (stop) return;
    if (Date.now() - started > BUDGET_MS) { stop = 'time limit'; return; }
    try { await corral.forge.call(w.repo, `/actions/runs/${r.id}`, { method: 'DELETE' }); done++; } catch (e) {
      errors.push(e.message);
      // no right, no such route, or no request left: the next ones would answer the same
      if (/rate limit/i.test(e.message) || (!done && errors.length >= 3)) stop = e.message;
    }
  });
  return { done, errors, left: runs.length - done, stop };
}

// ---- the table ------------------------------------------------------------------------------------------------------
const STATE = {
  live: { text: 'in place', tone: 'ok' },
  off: { text: 'disabled', tone: 'warn' },
  gone: { text: 'file deleted', tone: 'warn' },
  branch: { text: 'on another branch', tone: 'run' },
  unread: { text: 'not read here', tone: '' },
  forge: { text: 'run by the forge', tone: '' },
};

/** Every workflow, file or registration: [{ path, name, state, file, entry, calls, managed, branches }]. */
async function survey(corral, w) {
  const problems = [];
  await git(corral, w, ['fetch', '-q', '--prune', 'origin']).catch((e) => problems.push(`${e.message}: the files are those of the last fetch, and none can be deleted`));
  const files = await filesOf(corral, w, w.ref);
  const read = new Set(readBy(w.kind, files));
  const { calls, managed } = await links(corral, w, files);
  const readDir = read.size ? [...read][0].split('/').slice(0, -1).join('/') : { gitea: '.gitea/workflows', forgejo: '.forgejo/workflows' }[w.kind] || '.github/workflows';
  const forge = await registered(corral, w, readDir, files).catch((e) => { problems.push(`${w.label} does not give its workflows: ${e.message}`); return []; });
  // GitLab answers .gitlab-ci.yml whether the file exists or not
  const entries = forge.filter((x) => files.includes(x.path) || x.runs || w.kind === 'github');
  const lost = entries.filter((x) => !files.includes(x.path) && !x.path.startsWith('dynamic/'));
  const branches = await elsewhere(corral, w, lost.map((x) => x.path));
  const list = files.map((path) => {
    const entry = entries.find((x) => x.path === path) || null;
    return { path, file: true, entry, name: entry?.name || base(path), state: !read.has(path) ? 'unread' : entry && entry.state !== 'active' ? 'off' : 'live', calls: [...(calls[path] || [])], managed: managed.has(path), branches: [] };
  });
  for (const x of entries.filter((e) => !files.includes(e.path))) list.push({ path: x.path, file: false, entry: x, name: x.name, state: x.path.startsWith('dynamic/') ? 'forge' : branches[x.path] ? 'branch' : 'gone', calls: [], managed: false, branches: branches[x.path] || [] });
  const order = Object.keys(STATE);
  return { files, list: list.sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || a.path.localeCompare(b.path)), problems };
}

const about = (x, w) => ({
  live: x.managed ? 'written by Corral from ci/ci.yml' : x.calls.length ? `called by ${x.calls.map(base).join(', ')}` : '',
  off: 'the forge no longer runs it',
  gone: 'listed until its last run is deleted',
  branch: x.branches.length > 2 ? `${x.branches.slice(0, 2).join(', ')} and ${x.branches.length - 2} more` : x.branches.join(', '),
  unread: `${w.label} does not read this file${x.managed ? ' (written by Corral)' : ''}`,
  forge: 'no file: turned on in the settings of the repository',
}[x.state]);

function view(w, { list, problems }, notes = []) {
  const gone = list.filter((x) => x.state === 'gone');
  const blocked = problems.some((p) => /none can be deleted/.test(p));
  const how = { id: 'how', label: 'The files', type: 'select', value: 'pr', options: [{ value: 'pr', label: w.kind === 'gitlab' ? 'Through a merge request' : 'Through a pull request' }, { value: 'direct', label: `Commit on ${w.branch} now` }] };
  const runs = { id: 'runs', label: 'Their runs', type: 'select', value: 'delete', options: [{ value: 'delete', label: 'Delete them, with their logs' }, { value: 'keep', label: 'Keep them' }] };
  return {
    view: {
      kind: 'table', icon: 'flow', title: `Workflow files of ${w.repo}`, repo: w.repo, viewKey: 'workflow-files', select: true, selectionScope: 'visible',
      notes: [...notes, `${w.label} · ${w.branch}`, `${plural(list.filter((x) => x.file).length, 'file')}${gone.length ? `, ${gone.length} without file` : ''}`],
      problems,
      columns: [{ id: 'workflow', label: 'Workflow', width: 46 }, { id: 'state', label: 'State', width: 34 }, { id: 'runs', label: 'Runs', width: 20 }],
      filters: [{ id: 'state', label: 'State', options: Object.entries(STATE).map(([value, s]) => ({ value, label: s.text })) }],
      rows: list.map((x) => ({
        id: encodeURIComponent(x.path), tone: STATE[x.state].tone, facets: { state: x.state },
        url: x.file ? `${w.web}/${{ gitlab: '-/blob', github: 'blob' }[w.kind] || 'src/branch'}/${w.branch.split('/').map(encodeURIComponent).join('/')}/${x.path}` : x.entry?.last?.html_url,
        cells: {
          workflow: { text: x.name === x.path ? base(x.path) : x.name, sub: x.path },
          state: { text: STATE[x.state].text, tone: STATE[x.state].tone, sub: about(x, w) },
          runs: x.entry?.runs ? { text: `${x.entry.runs}${x.entry.more ? '+' : ''}`, sub: x.entry.last ? `last: ${ago(x.entry.last.created_at)}` : '' } : '0',
        },
        actions: [
          x.file && !blocked ? { label: 'Delete', icon: 'trash', command: 'remove', danger: true, fields: x.entry?.runs ? [how, runs] : [how] } : null,
          x.entry?.runs ? { label: x.state === 'gone' ? 'Remove from the list' : 'Delete the runs', icon: x.file ? 'history' : 'trash', command: 'purge', danger: true } : null,
          x.file && x.entry && ['live', 'off'].includes(x.state) && ['github', 'gitea'].includes(w.kind) ? { label: x.state === 'off' ? 'Enable' : 'Disable', icon: x.state === 'off' ? 'play' : 'stop', command: 'toggle', args: { on: x.state === 'off' ? '1' : '' } } : null,
        ].filter(Boolean),
      })),
      actions: [
        gone.length ? { label: `Remove the ${gone.length} without file`, icon: 'trash', command: 'purge', args: { scope: 'gone' }, kind: 'primary', danger: true } : null,
        blocked ? null : { label: 'Delete', icon: 'trash', command: 'remove', selection: true, danger: true, fields: [how, runs] },
        { label: 'Delete the runs', icon: 'history', command: 'purge', selection: true, danger: true },
        { label: 'Refresh', icon: 'refresh', command: 'files' },
      ].filter(Boolean),
      empty: 'No workflow: no pipeline file on the default branch, and nothing registered on the forge.',
      foot: 'The forge lists a workflow as long as one of its runs exists, even when its file is gone: deleting its runs removes it from the list. Nothing is deleted before a confirmation with the exact list; a run in progress is never deleted.',
    },
  };
}

// ---- deletion -------------------------------------------------------------------------------------------------------
/** A tree without some paths: written with git alone, the index and the working folder are not touched. */
async function treeWithout(corral, w, tree, paths) {
  const out = await git(corral, w, ['ls-tree', tree]);
  if (out.length >= LIMIT) throw new Error('A folder of the repository is too large to be written again: delete the file by hand.');
  const inside = {};
  for (const p of paths) { const [head, ...rest] = p.split('/'); (inside[head] ||= []).push(rest.join('/')); }
  const kept = []; let met = 0;
  for (const line of out.split('\n').filter(Boolean)) {
    const [meta, name] = line.split('\t');
    if (!inside[name]) { kept.push(line); continue; }
    met++;
    if (inside[name].includes('')) continue;
    const [mode, type, sha] = meta.split(' ');
    const next = await treeWithout(corral, w, sha, inside[name]);
    if (next) kept.push(`${mode} ${type} ${next}\t${name}`);
  }
  if (met !== Object.keys(inside).length) throw new Error(`Not found on ${w.branch}: ${paths.join(', ')}. Refresh the table.`);
  return kept.length ? (await git(corral, w, ['mktree', '--missing'], { input: `${kept.join('\n')}\n` })).trim() : '';
}

/** Commits the deletion on top of the default branch and pushes it: { sha, url } (url: the pull request, or its form). */
async function removeFiles(corral, w, paths, how) {
  const parent = (await git(corral, w, ['rev-parse', '--verify', `${w.ref}^{commit}`])).trim();
  const tree = await treeWithout(corral, w, `${parent}^{tree}`, paths);
  if (!tree) throw new Error('Nothing would be left in the repository.');
  const title = `ci: remove ${paths.length === 1 ? base(paths[0]) : plural(paths.length, 'workflow file')}`;
  const text = `Removed from ${w.branch}:\n${paths.map((p) => `- ${p}`).join('\n')}`;
  const sign = (await git(corral, w, ['config', '--type=bool', '--get', 'commit.gpgsign'], { ok: [0, 1] })).trim() === 'true' ? ['-S'] : [];
  const sha = (await git(corral, w, ['commit-tree', tree, '-p', parent, ...sign, '-m', title, '-m', text])).trim();
  const refused = (e) => new Error(`${w.label} refused the push, nothing was deleted: ${e.message}${how === 'direct' ? ' · a protected branch takes a pull request' : ''}`);
  if (how === 'direct') {
    // no force: a branch that moved since the table was read refuses
    await git(corral, w, ['push', 'origin', `${sha}:refs/heads/${w.branch}`], { timeout: 300000 }).catch((e) => { throw refused(e); });
    return { sha, url: '' };
  }
  const branch = `ci/remove-workflows-${sha.slice(0, 8)}`;
  const options = w.kind === 'gitlab' ? ['-o', 'merge_request.create', '-o', `merge_request.target=${w.branch}`, '-o', 'merge_request.remove_source_branch'] : [];
  const push = await corral.exec('git', ['push', ...options, 'origin', `${sha}:refs/heads/${branch}`], { cwd: w.dir, timeout: 300000 });
  if (push.code !== 0) throw refused(new Error((push.stderr || '').trim().split('\n').slice(-3).join(' · ')));
  if (w.kind === 'gitlab') {
    const url = /https?:\/\/\S+\/-\/merge_requests\/\d+/.exec(push.stderr || '')?.[0];
    return { sha, branch, opened: !!url, url: url || `${w.web}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${encodeURIComponent(branch)}` };
  }
  if (w.kind === 'github') {
    const r = await corral.exec('gh', ['pr', 'create', '-R', `${w.host}/${w.slug}`, '--base', w.branch, '--head', branch, '--title', title, '--body', text], { cwd: w.dir, timeout: 60000 });
    const url = r.code === 0 && /https:\/\/\S+\/pull\/\d+/.exec(r.stdout || '')?.[0];
    if (url) return { sha, branch, opened: true, url };
  }
  return { sha, branch, opened: false, url: `${w.web}/compare/${w.branch}...${branch}${w.kind === 'github' ? '?expand=1' : ''}` };
}

/** The runs that a deletion takes, and those it leaves: { doomed, running, more }. */
async function doomedOf(corral, w, chosen) {
  const doomed = new Map(); let running = 0; let more = false;
  for (const x of chosen.filter((c) => c.entry?.runs)) {
    const r = await runsOf(corral, w, x.entry);
    more ||= r.more;
    for (const run of r.runs) if (run.status === 'completed') doomed.set(String(run.id), run); else running++;
  }
  return { doomed: [...doomed.values()], running, more };
}
/** The list of a confirmation: a window shows only so much, what follows it must stay visible. */
const listed = (lines) => [...lines.slice(0, 25), ...(lines.length > 25 ? [`… and ${lines.length - 25} more`] : [])];
const runsLine = (d) => `${plural(d.doomed.length, 'run')} to delete, with ${d.doomed.length === 1 ? 'its' : 'their'} logs${d.more ? ' (the most recent ones: do it again for the rest)' : ''}${d.running ? `; ${d.running} in progress kept` : ''}. This cannot be undone.`;

async function start(corral, a) {
  const w = await where(corral, a.repo);
  const found = await survey(corral, w);
  const wanted = new Set(ids(a.ids).map(decodeURIComponent));
  const chosen = found.list.filter((x) => (a.scope === 'gone' ? x.state === 'gone' : wanted.has(x.path)));
  if (a.scope === 'gone' && found.problems.length) throw new Error(`Not sure which files are gone: ${found.problems[0]}`);
  if (!chosen.length) throw new Error('Nothing left to delete among these workflows: refresh the table.');
  return { w, found, chosen, started: Date.now() };
}
const report = (corral, w, r) => {
  const text = `${plural(r.done, 'run')} deleted${r.left ? `, ${r.left} left${r.errors.length ? ` (${r.errors[0]})` : r.stop ? ` (${r.stop}: do it again)` : ''}` : ''}`;
  corral.out(`${w.repo}: ${text}`, r.left ? 'warn' : 'ok');
  return text;
};

module.exports = {
  async files(a, corral) {
    const w = await where(corral, a.repo);
    return view(w, await survey(corral, w));
  },

  /** Deletes the files of the chosen workflows, then their runs when asked. */
  async remove(a, corral) {
    const { w, found, chosen, started } = await start(corral, a);
    const how = a.how === 'direct' ? 'direct' : 'pr';
    const files = chosen.filter((x) => x.file);
    if (files.length && found.problems.some((p) => /none can be deleted/.test(p))) throw new Error(found.problems[0]);
    const d = a.runs === 'delete' ? await doomedOf(corral, w, chosen) : { doomed: [], running: 0 };
    if (!files.length && !d.doomed.length) throw new Error('These workflows have no file here, and no finished run to delete.');
    const orphans = files.filter((x) => x.calls.some((c) => !files.some((y) => y.path === c)));
    // Gitea and Forgejo go to their next folder when the first one is empty: files that never ran would start
    const left = found.files.filter((f) => !files.some((y) => y.path === f));
    const woken = files.length ? readBy(w.kind, left).filter((f) => found.list.find((x) => x.path === f)?.state === 'unread') : [];
    const detail = [
      ...listed(files.map((x) => `− ${x.path}`)),
      files.length ? (how === 'direct' ? `\nCommitted on ${w.branch} and pushed now.` : `\nOn a new branch, through a ${w.kind === 'gitlab' ? 'merge' : 'pull'} request: the files leave ${w.branch} once it is merged.`) : '',
      ...orphans.map((x) => `⚠ ${base(x.path)} is called by ${x.calls.filter((c) => !files.some((y) => y.path === c)).map(base).join(', ')}, which will fail without it.`),
      woken.length ? `⚠ ${w.label} will then read ${woken[0].split('/').slice(0, -1).join('/')} and run ${woken.map(base).join(', ')}.` : '',
      files.some((x) => x.managed) ? '⚠ Corral writes the pipeline from ci/ci.yml: without it this repository no longer checks nor delivers, and the next generation writes it again.' : '',
      d.doomed.length || d.running ? `\n${runsLine(d)}` : '',
    ].filter(Boolean).join('\n');
    if (!await corral.confirm(files.length ? `Delete ${plural(files.length, 'workflow file')} of ${w.repo}?` : `Delete the runs of ${plural(chosen.length, 'workflow')} of ${w.repo}?`, detail)) return view(w, found, ['nothing deleted']);
    const notes = [];
    if (files.length) {
      const r = await removeFiles(corral, w, files.map((x) => x.path), how);
      const said = how === 'direct' ? `${plural(files.length, 'file')} deleted on ${w.branch}` : r.opened ? `request open: ${r.url}` : `branch ${r.branch} pushed: open its request`;
      notes.push(said);
      corral.out(`${w.repo}: ${said}${r.opened === false ? ` · ${r.url}` : ''}`, 'ok');
      if (r.url) await corral.offerLink?.(r.url, r.opened ? 'The request that deletes the files' : 'Open the request that deletes the files');
    }
    if (d.doomed.length) notes.push(report(corral, w, await deleteRuns(corral, w, d.doomed, started)));
    return view(w, await survey(corral, w), notes);
  },

  /** Deletes the finished runs of the chosen workflows; without a file, a workflow then leaves the list of the forge. */
  async purge(a, corral) {
    const { w, found, chosen, started } = await start(corral, a);
    const d = await doomedOf(corral, w, chosen);
    if (!d.doomed.length) throw new Error(d.running ? 'Only runs in progress: cancel them or wait for their end.' : 'No run to delete.');
    const detail = `${listed(chosen.filter((x) => x.entry?.runs).map((x) => `− ${x.path} (${x.entry.runs}${x.entry.more ? '+' : ''})`)).join('\n')}\n\n${runsLine(d)}`;
    if (!await corral.confirm(`Delete the runs of ${plural(chosen.length, 'workflow')} of ${w.repo}?`, detail)) return view(w, found, ['nothing deleted']);
    const text = report(corral, w, await deleteRuns(corral, w, d.doomed, started));
    return view(w, await survey(corral, w), [text]);
  },

  async toggle(a, corral) {
    const { w, chosen } = await start(corral, a);
    const x = chosen[0].entry;
    if (!x) throw new Error('The forge has not registered this workflow.');
    await corral.forge.call(w.repo, `/actions/workflows/${encodeURIComponent(x.id)}/${a.on ? 'enable' : 'disable'}`, { method: 'PUT' });
    corral.out(`${w.repo}: ${x.path} ${a.on ? 'enabled' : 'disabled'}`, 'ok');
    return view(w, await survey(corral, w), [`${base(x.path)} ${a.on ? 'enabled' : 'disabled'}`]);
  },
};
module.exports._test = { readBy, isCi };
