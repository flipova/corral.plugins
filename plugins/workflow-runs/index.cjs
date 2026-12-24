'use strict';
/**
 * The runs of the pipelines on the forge, beside the pipelines of Corral: list them, filter them, rerun, cancel,
 * delete, and clean in bulk what failed or was cancelled, for one repository or the whole fleet; the workflows can be
 * run, enabled or disabled. Through Corral's forge client (GitHub, GitLab, Gitea, Forgejo, its own token, permission
 * forge); with an older Corral, GitHub through gh and GitLab through glab, from the origin of each repository. A run in progress is never deleted; deleting asks first and says how many.
 */
const BUDGET_MS = 8 * 60 * 1000; // a command of a plugin has ten minutes: a long cleanup stops before and says what is left
const STATUSES = ['all', 'failure', 'cancelled', 'success', 'in_progress', 'queued', 'skipped'];
const CLEAN = {
  failed: 'failed',
  cancelled: 'cancelled',
  both: 'failed and cancelled',
  old: 'every finished run older than N days (the last run of each workflow is kept)',
};

// ---- forges ---------------------------------------------------------------------------------------------------------
async function sh(corral, program, args, opts = {}) {
  const r = await corral.exec(program, args, { timeout: 120000, ...opts });
  if (r.code === 127) throw new Error(program === 'gh' ? 'GitHub CLI not found: install it (https://cli.github.com) and run gh auth login.' : 'glab not found: install it (https://gitlab.com/gitlab-org/cli) and run glab auth login.');
  if (r.code !== 0) throw new Error(`${program} ${args.slice(0, 3).join(' ')}: ${(r.stderr || r.stdout || '').trim().split('\n')[0]}`);
  return r.stdout || '';
}
const parse = (out) => (out.trim() ? JSON.parse(out) : []);

/** Where a repository of the fleet lives: { kind: github|gitlab, slug, host, dir }. */
async function where(corral, repo) {
  if (!repo) throw new Error('Choose a repository.');
  const r = (await corral.fleet()).find((x) => x.name === repo);
  if (!r?.cloned) throw new Error(`${repo}: not cloned.`);
  // a Corral with the forge API: every forge it knows (GitHub, GitLab, Gitea, Forgejo), its own token, no CLI
  if (corral.forge) {
    const info = await corral.forge.info(repo);
    return { kind: 'corral', label: info.label, forgeKind: info.kind, host: info.host, slug: `${info.org}/${info.repo}`, dir: r.dir, repo };
  }
  const o = (await corral.exec('git', ['remote', 'get-url', 'origin'], { cwd: r.dir, timeout: 15000 })).stdout.trim();
  const m = /^(?:https?:\/\/(?:[^@/]+@)?|ssh:\/\/(?:[^@/]+@)?|[^@/]+@)([^/:]+)(?::\d+)?[:/](.+?)(?:\.git)?\/?$/.exec(o);
  if (!m) throw new Error(`${repo}: origin ${o || '(none)'} is not a forge address.`);
  const host = m[1].toLowerCase();
  if (host === 'github.com' || host.endsWith('.ghe.com')) return { kind: 'github', host, slug: m[2], dir: r.dir, repo };
  if (host.includes('gitlab')) return { kind: 'gitlab', host, slug: m[2], dir: r.dir, repo };
  throw new Error(`${repo}: ${host} is neither GitHub nor GitLab: its runs are not managed here.`);
}

const GH_FIELDS = 'databaseId,number,displayTitle,workflowName,status,conclusion,event,headBranch,createdAt,updatedAt,url,attempt';
const GL_STATUS = { success: ['completed', 'success'], failed: ['completed', 'failure'], canceled: ['completed', 'cancelled'], canceling: ['in_progress', ''], skipped: ['completed', 'skipped'], manual: ['completed', 'action_required'], running: ['in_progress', ''], pending: ['queued', ''], created: ['queued', ''], preparing: ['queued', ''], waiting_for_resource: ['queued', ''], scheduled: ['queued', ''] };
const glPath = (w) => `projects/${encodeURIComponent(w.slug)}`;
const glab = (corral, w, args) => sh(corral, 'glab', ['api', ...(w.host !== 'gitlab.com' ? ['--hostname', w.host] : []), ...args]);

const fc = (corral, w, route, init) => corral.forge.call(w.repo, route, init);
const shape = (r) => ({ id: String(r.id), number: r.run_number, title: r.display_title || r.name || `run ${r.id}`, workflow: r.name || 'pipeline', status: r.status, conclusion: r.conclusion || '', branch: r.head_branch, event: r.event, created: r.created_at, updated: r.updated_at, url: r.html_url, attempt: r.run_attempt || 1 });

const forge = {
  // through Corral (permission forge): GitHub-shaped routes, translated by Corral for GitLab, Gitea and Forgejo
  corral: {
    async runs(corral, w, { status = 'all', workflow = '', branch = '', limit = 100 } = {}) {
      const out = [];
      for (let page = 1; out.length < limit && page <= 10; page++) {
        const q = new URLSearchParams({ per_page: String(Math.min(100, limit)), page: String(page), ...(status !== 'all' ? { status } : {}), ...(branch ? { branch } : {}) });
        const r = await fc(corral, w, `${workflow ? `/actions/workflows/${encodeURIComponent(workflow)}/runs` : '/actions/runs'}?${q}`);
        const list = r?.workflow_runs || [];
        out.push(...list);
        if (list.length < Math.min(100, limit)) break;
      }
      return out.slice(0, limit).map(shape);
    },
    del: (corral, w, id) => fc(corral, w, `/actions/runs/${id}`, { method: 'DELETE' }),
    rerun: (corral, w, id, failedOnly) => fc(corral, w, `/actions/runs/${id}/${failedOnly ? 'rerun-failed-jobs' : 'rerun'}`, { method: 'POST' }),
    cancel: (corral, w, id) => fc(corral, w, `/actions/runs/${id}/cancel`, { method: 'POST' }),
    async workflows(corral, w) {
      const r = await fc(corral, w, '/actions/workflows?per_page=100');
      return (r?.workflows || []).map((x) => ({ id: String(x.id), name: x.name, path: x.path, state: x.state }));
    },
    toggle: (corral, w, id, on) => fc(corral, w, `/actions/workflows/${encodeURIComponent(id)}/${on ? 'enable' : 'disable'}`, { method: 'PUT' }),
    async dispatch(corral, w, id, ref) {
      const branch = ref || (await fc(corral, w, '/'))?.default_branch || 'main';
      return fc(corral, w, `/actions/workflows/${encodeURIComponent(id)}/dispatches`, { method: 'POST', body: { ref: branch } });
    },
  },
  github: {
    async runs(corral, w, { status = 'all', workflow = '', branch = '', limit = 100 } = {}) {
      const args = ['run', 'list', '-R', w.slug, '-L', String(limit), '--json', GH_FIELDS];
      if (status !== 'all') args.push('-s', status);
      if (workflow) args.push('-w', workflow);
      if (branch) args.push('-b', branch);
      return parse(await sh(corral, 'gh', args)).map((r) => ({ id: String(r.databaseId), number: r.number, title: r.displayTitle, workflow: r.workflowName, status: r.status, conclusion: r.conclusion || '', branch: r.headBranch, event: r.event, created: r.createdAt, updated: r.updatedAt, url: r.url, attempt: r.attempt || 1 }));
    },
    del: (corral, w, id) => sh(corral, 'gh', ['api', '-X', 'DELETE', `repos/${w.slug}/actions/runs/${id}`]),
    rerun: (corral, w, id, failed) => sh(corral, 'gh', ['run', 'rerun', id, '-R', w.slug, ...(failed ? ['--failed'] : [])]),
    cancel: (corral, w, id) => sh(corral, 'gh', ['run', 'cancel', id, '-R', w.slug]),
    async workflows(corral, w) {
      return parse(await sh(corral, 'gh', ['workflow', 'list', '-R', w.slug, '--all', '--json', 'id,name,path,state'])).map((x) => ({ id: String(x.id), name: x.name, path: x.path, state: x.state }));
    },
    toggle: (corral, w, id, on) => sh(corral, 'gh', ['workflow', on ? 'enable' : 'disable', id, '-R', w.slug]),
    dispatch: (corral, w, id, ref) => sh(corral, 'gh', ['workflow', 'run', id, '-R', w.slug, ...(ref ? ['--ref', ref] : [])]),
  },
  gitlab: {
    async runs(corral, w, { status = 'all', branch = '', limit = 100 } = {}) {
      const st = { failure: 'failed', cancelled: 'canceled', success: 'success', in_progress: 'running', queued: 'pending', skipped: 'skipped' }[status];
      const out = [];
      for (let page = 1; out.length < limit && page <= 10; page++) {
        const q = new URLSearchParams({ per_page: String(Math.min(100, limit)), page: String(page), ...(st ? { status: st } : {}), ...(branch ? { ref: branch } : {}) });
        const list = parse(await glab(corral, w, [`${glPath(w)}/pipelines?${q}`]));
        out.push(...list);
        if (list.length < Math.min(100, limit)) break;
      }
      return out.slice(0, limit).map((p) => { const [s, c] = GL_STATUS[p.status] || ['completed', p.status]; return { id: String(p.id), number: p.iid, title: p.name || `pipeline #${p.iid}`, workflow: p.name || 'pipeline', status: s, conclusion: c, branch: p.ref, event: p.source, created: p.created_at, updated: p.updated_at, url: p.web_url, attempt: 1 }; });
    },
    del: (corral, w, id) => glab(corral, w, ['-X', 'DELETE', `${glPath(w)}/pipelines/${id}`]),
    rerun: (corral, w, id) => glab(corral, w, ['-X', 'POST', `${glPath(w)}/pipelines/${id}/retry`]),
    cancel: (corral, w, id) => glab(corral, w, ['-X', 'POST', `${glPath(w)}/pipelines/${id}/cancel`]),
    async workflows() { throw new Error('GitLab has one pipeline per project (.gitlab-ci.yml): no workflow to list.'); },
  },
};

// ---- helpers --------------------------------------------------------------------------------------------------------
const ago = (iso) => { const s = (Date.now() - Date.parse(iso)) / 1000; return s < 90 ? 'just now' : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };
const took = (r) => { if (r.status !== 'completed' || !r.updated) return ''; const s = Math.max(0, (Date.parse(r.updated) - Date.parse(r.created)) / 1000); return s < 60 ? `${Math.round(s)} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`; };
const result = (r) => (r.status !== 'completed' ? (r.status === 'in_progress' ? 'running' : r.status) : r.conclusion || 'done');
const tone = (r) => (r.status !== 'completed' ? 'run' : r.conclusion === 'success' ? 'ok' : r.conclusion === 'failure' || r.conclusion === 'timed_out' || r.conclusion === 'startup_failure' ? 'bad' : r.conclusion === 'cancelled' ? 'warn' : '');
const failed = (r) => r.status === 'completed' && ['failure', 'timed_out', 'startup_failure'].includes(r.conclusion);
const ids = (a) => String(a || '').split(',').map((x) => x.trim()).filter(Boolean);

/** Runs `fn` on each item, four at a time, within the time left; returns { done, errors, left }. */
async function each(items, fn, started = Date.now()) {
  const errors = []; let done = 0; let i = 0;
  const worker = async () => {
    while (i < items.length) {
      if (Date.now() - started > BUDGET_MS) return;
      const it = items[i++];
      try { await fn(it); done++; } catch (e) { errors.push(`${it.id || it}: ${e.message}`); }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { done, errors, left: items.length - done - errors.length };
}

/** What a cleanup removes among the runs: never a run in progress. */
function toClean(runs, what, days) {
  const finished = runs.filter((r) => r.status === 'completed');
  if (what === 'failed') return finished.filter(failed);
  if (what === 'cancelled') return finished.filter((r) => r.conclusion === 'cancelled');
  if (what === 'both') return finished.filter((r) => failed(r) || r.conclusion === 'cancelled');
  if (what === 'old') {
    const limit = Date.now() - Math.max(1, Number(days) || 30) * 86400000;
    const last = new Set(Object.values(Object.fromEntries([...runs].reverse().map((r) => [r.workflow, r.id]))));
    return finished.filter((r) => Date.parse(r.created) < limit && !last.has(r.id));
  }
  throw new Error(`unknown cleanup ${what}`);
}

const cleanFields = (days = '30') => [
  { id: 'what', label: 'Delete', type: 'select', value: 'failed', options: Object.entries(CLEAN).map(([value, label]) => ({ value, label })) },
  { id: 'days', label: 'Days (for the runs older than N days)', value: days },
  { id: 'scan', label: 'Runs looked at (the most recent first)', value: '500' },
];

// ---- views ----------------------------------------------------------------------------------------------------------
function runsView(w, runs, f, notes = []) {
  const counts = { failed: runs.filter(failed).length, running: runs.filter((r) => r.status !== 'completed').length };
  return {
    view: {
      kind: 'table', icon: 'play', title: `Runs of ${w.repo}`, repo: w.repo, select: true,
      notes: [`${runs.length} runs${f.status !== 'all' ? ` · ${f.status}` : ''}${f.workflow ? ` · ${f.workflow}` : ''}${f.branch ? ` · ${f.branch}` : ''}`, `${counts.failed} failed · ${counts.running} running`, ...notes],
      columns: [{ id: 'title', label: 'Run' }, { id: 'workflow', label: 'Workflow' }, { id: 'branch', label: 'Branch', mono: true }, { id: 'event', label: 'Event' }, { id: 'result', label: 'Result', state: true }, { id: 'started', label: 'Started' }, { id: 'took', label: 'Duration' }],
      rows: runs.map((r) => ({
        id: r.id, tone: tone(r), url: r.url,
        cells: { title: `${r.title}${r.number ? ` #${r.number}` : ''}${r.attempt > 1 ? ` (attempt ${r.attempt})` : ''}`, workflow: r.workflow, branch: r.branch, event: r.event, result: result(r), started: ago(r.created), took: took(r) },
        actions: [
          failed(r) && (w.kind === 'github' || (w.kind === 'corral' && w.forgeKind !== 'gitlab')) ? { label: 'Rerun the failed jobs', icon: 'refresh', command: 'rerun', args: { failed: 'true', ...f } } : null,
          r.status === 'completed' ? { label: 'Rerun', icon: 'play', command: 'rerun', args: { ...f } } : { label: 'Cancel', icon: 'x', command: 'cancel', args: { ...f } },
          r.status === 'completed' ? { label: 'Delete', icon: 'trash', command: 'delete', args: { ...f }, danger: true, confirm: 'Delete this run and its logs from the forge? It cannot be undone.' } : null,
        ].filter(Boolean),
      })),
      actions: [
        { label: 'Filter', icon: 'filter', command: 'runs', fields: [
          { id: 'status', label: 'Result', type: 'select', value: f.status, options: STATUSES },
          { id: 'workflow', label: 'Workflow (name or file, empty: all)', value: f.workflow },
          { id: 'branch', label: 'Branch (empty: all)', value: f.branch },
          { id: 'limit', label: 'How many', value: String(f.limit) },
        ] },
        { label: 'Delete', icon: 'trash', command: 'delete', selection: true, args: { ...f }, danger: true, confirm: 'Delete the {n} selected runs and their logs from the forge? Runs in progress are kept. It cannot be undone.' },
        { label: 'Rerun', icon: 'play', command: 'rerun', selection: true, args: { ...f } },
        { label: 'Cancel', icon: 'x', command: 'cancel', selection: true, args: { ...f } },
        { label: 'Clean up', icon: 'trash', command: 'cleanup', kind: 'primary', danger: true, fields: cleanFields(), confirm: `Deletes from ${w.repo} the finished runs that match, with their logs. Runs in progress are never deleted. It cannot be undone.` },
        w.kind === 'github' || (w.kind === 'corral' && w.forgeKind !== 'gitlab') ? { label: 'Workflows', icon: 'flow', command: 'workflows' } : null,
        { label: 'Refresh', icon: 'refresh', command: 'runs', args: { ...f } },
      ].filter(Boolean),
      empty: 'No run matches.',
      foot: 'Select runs with the boxes (or all of them from the header) to delete, rerun or cancel them together. Clean up deletes in bulk the failed or cancelled runs, or the old ones.',
    },
  };
}

function filters(a) {
  return { status: STATUSES.includes(a.status) ? a.status : 'all', workflow: a.workflow || '', branch: a.branch || '', limit: Math.min(1000, Math.max(1, Number(a.limit) || 100)) };
}

async function bulk(corral, a, fn, verb) {
  const w = await where(corral, a.repo);
  const list = ids(a.ids);
  if (!list.length) throw new Error('No run selected.');
  const r = await each(list, (id) => fn(w, id));
  corral.out(`${w.repo}: ${r.done} run(s) ${verb}${r.errors.length ? `, ${r.errors.length} failed: ${r.errors.slice(0, 3).join(' · ')}` : ''}${r.left ? `, ${r.left} left (time limit): run it again` : ''}`, r.errors.length ? 'warn' : 'ok');
  const f = filters(a);
  return runsView(w, await forge[w.kind].runs(corral, w, f), f, [`${r.done} ${verb}`]);
}

module.exports = {
  async runs(a, corral) {
    const w = await where(corral, a.repo);
    const f = filters(a);
    return runsView(w, await forge[w.kind].runs(corral, w, f), f);
  },

  delete: (a, corral) => bulk(corral, a, async (w, id) => forge[w.kind].del(corral, w, id), 'deleted'),
  rerun: (a, corral) => bulk(corral, a, async (w, id) => forge[w.kind].rerun(corral, w, id, a.failed === 'true'), a.failed === 'true' ? 'rerun (failed jobs)' : 'rerun'),
  cancel: (a, corral) => bulk(corral, a, async (w, id) => forge[w.kind].cancel(corral, w, id), 'cancelled'),

  /** Bulk cleanup of one repository, or of the repositories given in names (the fleet). */
  async cleanup(a, corral) {
    const started = Date.now();
    const what = CLEAN[a.what] ? a.what : 'failed';
    const scan = Math.min(1000, Math.max(1, Number(a.scan) || 500));
    const names = a.names ? ids(a.names) : !a.repo && a.ids ? ids(a.ids) : [a.repo]; // from the fleet table: the selected repositories
    const report = [];
    for (const name of names) {
      try {
        const w = await where(corral, name);
        const runs = await forge[w.kind].runs(corral, w, { limit: scan });
        const doomed = toClean(runs, what, a.days);
        const r = await each(doomed, (run) => forge[w.kind].del(corral, w, run.id), started);
        report.push({ name, found: doomed.length, ...r, w });
        corral.out(`${name}: ${r.done}/${doomed.length} run(s) deleted (${what})${r.errors.length ? ` · ${r.errors.length} error(s)` : ''}${r.left ? ` · ${r.left} left` : ''}`, r.errors.length ? 'warn' : 'ok');
      } catch (e) { report.push({ name, found: 0, done: 0, errors: [e.message], left: 0 }); corral.out(`${name}: ${e.message}`, 'warn'); }
      if (Date.now() - started > BUDGET_MS) { corral.out('Time limit reached: run the cleanup again for what is left.', 'warn'); break; }
    }
    if (names.length === 1 && report[0]?.w) {
      const f = filters(a);
      const r = report[0];
      return runsView(r.w, await forge[r.w.kind].runs(corral, r.w, f), f, [`${r.done} deleted (${what})${r.left ? ` · ${r.left} left` : ''}`]);
    }
    return fleetView(report.map((r) => ({ repo: r.name, cells: { found: String(r.found), deleted: String(r.done), left: String(r.left || 0), errors: r.errors.join(' · ') }, tone: r.errors.length ? 'bad' : r.left ? 'warn' : 'ok' })), `Cleanup: ${CLEAN[what]}`, [{ id: 'found', label: 'Matching' }, { id: 'deleted', label: 'Deleted' }, { id: 'left', label: 'Left' }, { id: 'errors', label: 'Errors' }], names);
  },

  /** The state of the pipelines of several repositories (the selection of the fleet, else all of it). */
  async fleet(a, corral) {
    const all = (await corral.fleet()).filter((r) => r.cloned && r.enabled);
    const names = a.names ? ids(a.names) : all.map((r) => r.name);
    const rows = [];
    for (const name of names) {
      try {
        const w = await where(corral, name);
        const runs = await forge[w.kind].runs(corral, w, { limit: 50 });
        const last = runs[0];
        rows.push({ repo: name, tone: last ? tone(last) : '', url: last?.url, cells: { last: last ? `${result(last)} · ${last.workflow}` : 'no run', when: last ? ago(last.created) : '', failed: String(runs.filter(failed).length), running: String(runs.filter((r) => r.status !== 'completed').length) } });
      } catch (e) { rows.push({ repo: name, tone: 'warn', cells: { last: e.message, when: '', failed: '', running: '' } }); }
    }
    return fleetView(rows, 'Runs of the fleet', [{ id: 'last', label: 'Last run' }, { id: 'when', label: 'When' }, { id: 'failed', label: 'Failed (last 50)' }, { id: 'running', label: 'Running' }], names);
  },

  async workflows(a, corral) {
    const w = await where(corral, a.repo);
    const list = await forge[w.kind].workflows(corral, w);
    return {
      view: {
        kind: 'table', icon: 'flow', title: `Workflows of ${w.repo}`, repo: w.repo, select: false,
        notes: [`${list.length} workflows`],
        columns: [{ id: 'name', label: 'Workflow' }, { id: 'path', label: 'File', mono: true }, { id: 'state', label: 'State', state: true }],
        rows: list.map((x) => ({
          id: x.id, tone: x.state === 'active' ? 'ok' : 'warn', url: `https://${w.host}/${w.slug}/actions/workflows/${x.path.split('/').pop()}`,
          cells: { name: x.name, path: x.path, state: x.state.replace(/_/g, ' ') },
          actions: [
            x.state === 'active' ? { label: 'Run', icon: 'play', command: 'dispatch', fields: [{ id: 'ref', label: 'Branch or tag (empty: the default branch)', value: '' }], confirm: `Run ${x.name} (it must accept workflow_dispatch).` } : null,
            x.state === 'active' ? { label: 'Disable', icon: 'x', command: 'toggle', args: { on: 'false' }, confirm: `Disable ${x.name}? It stops running until enabled again.` } : { label: 'Enable', icon: 'check', command: 'toggle', args: { on: 'true' } },
            { label: 'Runs', icon: 'table', command: 'runs', args: { workflow: x.path.split('/').pop() } },
          ].filter(Boolean),
        })),
        actions: [{ label: 'All runs', icon: 'table', command: 'runs' }, { label: 'Refresh', icon: 'refresh', command: 'workflows' }],
      },
    };
  },

  async toggle(a, corral) {
    const w = await where(corral, a.repo);
    const [id] = ids(a.ids);
    await forge[w.kind].toggle(corral, w, id, a.on === 'true');
    corral.out(`${w.repo}: workflow ${a.on === 'true' ? 'enabled' : 'disabled'}`, 'ok');
    return module.exports.workflows(a, corral);
  },

  async dispatch(a, corral) {
    const w = await where(corral, a.repo);
    const [id] = ids(a.ids);
    await forge[w.kind].dispatch(corral, w, id, a.ref || '');
    corral.out(`${w.repo}: workflow dispatched${a.ref ? ` on ${a.ref}` : ''}`, 'ok');
    return module.exports.workflows(a, corral);
  },
};

function fleetView(rows, title, columns, names) {
  return {
    view: {
      kind: 'table', icon: 'layers', title, repo: '', select: true,
      notes: [`${rows.length} repositories`],
      columns: [{ id: 'repo', label: 'Repository' }, ...columns],
      rows: rows.map((r) => ({ id: r.repo, tone: r.tone, url: r.url, cells: { repo: r.repo, ...r.cells }, actions: [{ label: 'Runs', icon: 'table', command: 'runs', args: { repo: r.repo } }] })),
      actions: [
        { label: 'Clean up', icon: 'trash', command: 'cleanup', selection: true, kind: 'primary', danger: true, fields: cleanFields(), confirm: 'Deletes from the {n} selected repositories the finished runs that match, with their logs. Runs in progress are never deleted. It cannot be undone.' },
        { label: 'Refresh', icon: 'refresh', command: 'fleet', args: { names: names.join(',') } },
      ],
      foot: 'Select repositories to clean them together; Runs opens the runs of one repository.',
    },
  };
}

module.exports._test = { toClean, where, filters, forge };
