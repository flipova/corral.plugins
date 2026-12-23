'use strict';
/**
 * The releases of the ecosystem as a flow (in the spirit of Node-RED): a start, one column per wave of repos.deps.txt,
 * a wire for each dependency that matters (one already implied by another is not drawn), and an end. Each repository
 * says what it would release: its last version, the commits since, the advised next version (or nothing new).
 *
 * Running the flow releases wave by wave through the pipeline of each repository (its workflow release.yml, dispatched
 * with the advised bump and the channel), then waits until every run of the wave is finished (the run on the branch,
 * then the one on the new tag, which delivers) before starting the next wave. A wave that fails stops the flow. The
 * progress is kept: a run cut short (time limit, closed window) resumes where it stopped.
 */
const WORKFLOW = 'release.yml';
const BUDGET_MS = 8 * 60 * 1000; // a command of a plugin has ten minutes: the flow stops before, and resumes

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const advisedOf = (info) => (info?.bump === 'major' || info?.bump === 'minor' || info?.bump === 'patch' ? info.bump : info?.commits ? 'patch' : '');
const CHANNELS = ['latest', 'rc', 'beta', 'alpha'];
const KINDS = ['advised', 'patch', 'minor', 'major', 'next'];
const KIND_LABEL = { advised: 'advised (from the commits of each repository)', patch: 'patch', minor: 'minor', major: 'major', next: 'next (the next pre-release, or its stable version on latest)' };
const fields = (channel, kind, { exact = false } = {}) => [
  { id: 'channel', label: 'Channel', type: 'select', value: channel, options: CHANNELS.map((c) => ({ value: c, label: c === 'latest' ? 'latest (stable)' : c })) },
  { id: 'kind', label: 'Kind of version', type: 'select', value: kind, options: (exact ? KINDS.filter((k) => k !== 'advised') : KINDS).map((k) => ({ value: k, label: KIND_LABEL[k] })) },
  ...(exact ? [{ id: 'version', label: 'Exact version instead (1.4.0, 2.0.0-rc.1): empty to compute it', mono: true }] : []),
];

/** The version the pipeline will compute (the same rule as the step "the next version" of release.yml). */
function predict(latest, bump, channel) {
  const m = /^(.*?)(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?$/.exec(latest || '');
  const prefix = m ? m[1] : 'v';
  let core = m ? [+m[2], +m[3], +m[4]] : [0, 0, 0];
  const ch = m?.[5] || '', n = +(m?.[6] || 0);
  const next = bump === 'next' && ch;
  if (!next) core = bump === 'major' ? [core[0] + 1, 0, 0] : bump === 'minor' ? [core[0], core[1] + 1, 0] : [core[0], core[1], core[2] + 1];
  const base = core.join('.');
  return prefix + (channel === 'latest' ? base : next && ch === channel ? `${base}-${channel}.${n + 1}` : `${base}-${channel}.1`);
}

/** The dependencies that matter: one reached through another dependency is implied. */
function direct(nodes) {
  const deps = Object.fromEntries(nodes.map((n) => [n.name, n.deps]));
  const reach = (n, seen = new Set()) => { for (const d of deps[n] || []) if (!seen.has(d)) { seen.add(d); reach(d, seen); } return seen; };
  return Object.fromEntries(nodes.map((n) => [n.name, n.deps.filter((d) => !n.deps.some((o) => o !== d && reach(o).has(d)))]));
}

async function plan(corral, channel = 'latest', kind = 'advised') {
  const eco = await corral.ecosystem();
  if (eco.problems?.length) throw new Error('repos.deps.txt: ' + eco.problems.slice(0, 3).join(' · '));
  const linked = eco.nodes.filter((n) => !n.isolated);
  const infos = {};
  for (const n of linked) {
    if (!n.cloned || !n.enabled) continue;
    try { infos[n.name] = await corral.release(n.name); } catch (e) { infos[n.name] = { error: e.message }; }
  }
  const rows = linked.map((n) => {
    const info = infos[n.name];
    const advised = advisedOf(info);
    // advised: only what changed is released; a kind chosen for all releases each repository that has commits since its last version
    const bump = kind === 'advised' ? advised : info?.commits || !info?.latest ? kind : '';
    return { ...n, latest: info?.latest || '', commits: info?.commits || 0, advised, bump, next: bump && info ? predict(info.latest, bump, channel) : '', error: info?.error || '' };
  });
  return { eco, rows, waves: eco.waves };
}

/**
 * Where each node sits: one column per wave with room between columns for the wires, the start on the left, the end
 * on the right, and inside a column the order that crosses least (a few barycenter sweeps).
 */
function place(rows, keep, waves) {
  const W = 150, H = 40, COL = W + 130, ROW = H + 30;
  const wave = Object.fromEntries(rows.map((r) => [r.name, r.wave]));
  const cols = waves.map((_, i) => rows.filter((r) => r.wave === i).map((r) => r.name));
  // a wire that skips a wave goes through a free slot of each wave it crosses (one per sender): it never runs over a card
  const up = {};
  for (const r of rows) up[r.name] = [];
  for (const r of rows) for (const d of keep[r.name]) {
    let from = d;
    for (let w = wave[d] + 1; w < r.wave; w++) {
      const via = `~${d}@${w}`;
      if (!up[via]) { up[via] = [from]; cols[w].push(via); }
      from = via;
    }
    up[r.name].push(from);
  }
  const down = {};
  for (const [n, l] of Object.entries(up)) for (const d of l) (down[d] ||= []).push(n);
  const at = () => Object.fromEntries(cols.flatMap((c) => c.map((n, i) => [n, i - (c.length - 1) / 2])));
  for (let s = 0; s < 12; s++) {
    const range = s % 2 ? [...cols.keys()].reverse() : [...cols.keys()];
    for (const i of range) {
      const y = at();
      const near = (n) => { const l = ((s % 2 ? down[n] : up[n]) || []).filter((x) => y[x] !== undefined); return l.length ? l.reduce((a, x) => a + y[x], 0) / l.length : y[n]; };
      cols[i] = cols[i].map((n, k) => [n, near(n), k]).sort((a, b) => a[1] - b[1] || a[2] - b[2]).map((x) => x[0]);
    }
  }
  const tall = Math.max(1, ...cols.map((c) => c.length));
  const pos = {}, slot = {};
  cols.forEach((c, i) => c.forEach((n, k) => {
    const xy = [(i + 1) * COL, ((tall - c.length) / 2 + k) * ROW];
    if (n.startsWith('~')) slot[n] = [xy[0] - 12, xy[1] + H / 2, W + 24]; else pos[n] = xy;
  }));
  const via = {};
  for (const r of rows) for (const d of keep[r.name]) {
    const runs = [];
    for (let w = wave[d] + 1; w < r.wave; w++) runs.push(slot[`~${d}@${w}`]);
    if (runs.length) via[`${d}>${r.name}`] = runs;
  }
  const mid = ((tall - 1) * ROW) / 2;
  pos.start = [0, mid];
  pos.end = [(cols.length + 1) * COL, mid];
  return { pos, via };
}

function view(p, state, { repo, channel, kind }) {
  const keep = direct(p.rows);
  const nodes = [{ id: 'start', label: 'Start', kind: 'trigger', group: 'start', detail: { what: `${p.waves.length} waves · channel ${channel} · ${kind === 'advised' ? 'advised version per repository' : kind}`, how: state ? `In progress: wave ${state.wave + 1}, ${state.done.length} repositories released` : 'Run the flow to release wave by wave.' } }];
  const groups = [{ id: 'start', label: '' }, ...p.waves.map((_, i) => ({ id: `w${i}`, label: `Wave ${i + 1}` })), { id: 'end', label: '' }];
  const edges = [];
  for (const r of p.rows) {
    const done = state?.done?.includes(r.name);
    const failed = state?.failed === r.name;
    const sub = !r.cloned ? 'not cloned' : r.error ? r.error.slice(0, 40) : r.next ? `${r.latest || 'no version'} → ${r.next} · ${r.commits} commit(s)` : `${r.latest || 'no version'} · nothing new`;
    nodes.push({
      id: r.name, label: r.name, group: `w${r.wave}`,
      kind: r.next && r.cloned ? 'step' : 'skip',
      stage: failed ? 'security' : done ? 'docs' : r.next ? 'deliver' : 'verify',
      sub: done ? `released ${state.versions?.[r.name] || ''}`.trim() : failed ? 'failed: see its pipeline' : sub,
      detail: {
        what: [r.kind !== 'other' ? r.kind : '', r.note].filter(Boolean).join(' · ') || r.name,
        how: [`Needs: ${r.deps.join(', ') || 'nothing in the ecosystem'}`, `Needed by: ${r.dependents.join(', ') || 'nothing'}`, r.next ? `Next: ${r.next} (${r.bump}${r.advised && r.advised !== r.bump ? `, advised ${r.advised}` : ''}, ${r.commits} commit(s) since ${r.latest || 'the start'})` : 'Nothing to release', `Pipeline: ${WORKFLOW}, dispatched with release=${r.bump || r.advised || 'patch'} channel=${channel}`].join('\n'),
        url: r.url || undefined,
      },
      actions: r.cloned ? [{ label: r.next ? `Release ${r.next}` : 'Release…', command: 'release', args: { target: r.name }, fields: fields(channel, r.bump || r.advised || 'patch', { exact: true }), confirm: `Dispatch the pipeline of ${r.name} (${WORKFLOW}).` }] : [],
    });
    if (r.wave === 0) edges.push(['start', r.name]);
    for (const d of keep[r.name]) edges.push([d, r.name]);
    if (!r.dependents.length) edges.push([r.name, 'end']);
  }
  nodes.push({ id: 'end', label: 'Ecosystem released', kind: 'trigger', group: 'end', detail: { what: 'Every wave delivered' } });
  const toRelease = p.rows.filter((r) => r.next && r.cloned).length;
  return {
    view: {
      kind: 'graph', title: 'Release flow of the ecosystem', repo, nodes, edges, groups, ...place(p.rows, keep, p.waves),
      notes: [`channel ${channel}`, kind === 'advised' ? 'advised versions' : `${kind} for all`, `${toRelease} repositories to release`, state ? `run in progress (wave ${state.wave + 1})` : '', p.eco.isolated.length ? `${p.eco.isolated.length} not linked yet (not in the flow)` : ''].filter(Boolean),
      legend: { deliver: 'to release', verify: 'nothing new', docs: 'released', security: 'failed' },
      actions: [
        { label: state ? 'Resume the run' : 'Release the ecosystem', command: 'run', kind: 'primary', icon: 'rocket', fields: state ? null : fields(channel, kind), args: state ? { channel: state.channel, kind: state.kind } : {}, confirm: state ? `Resume the run on the channel ${state.channel}, from wave ${state.wave + 1}?` : 'Wave by wave: each wave waits until the one before is delivered.' },
        state ? { label: 'Forget the run', command: 'reset', args: { channel, kind }, icon: 'x' } : null,
        { label: 'Channel and version', command: 'flow', fields: fields(channel, kind), icon: 'tag' },
        { label: 'Refresh', command: 'flow', args: { channel, kind }, icon: 'refresh' },
      ].filter(Boolean),
    },
  };
}

/** Dispatch the pipeline of one repository; returns the time of the dispatch (to find its runs). */
async function dispatch(corral, row, channel, version = '') {
  const at = new Date(Date.now() - 5000).toISOString();
  const args = ['workflow', 'run', WORKFLOW, '-f', `release=${row.bump || row.advised || 'patch'}`, '-f', `channel=${channel}`, ...(version ? ['-f', `version=${version}`] : [])];
  const r = await corral.exec('gh', args, { cwd: row.dir, timeout: 60000 });
  if (r.code !== 0) throw new Error(`${row.name}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return at;
}

/** The runs of the pipeline started since a time: { pending, failed, succeeded }. */
async function runsSince(corral, row, since) {
  const r = await corral.exec('gh', ['run', 'list', '--workflow', WORKFLOW, '--limit', '20', '--json', 'status,conclusion,createdAt,event,headBranch,url'], { cwd: row.dir, timeout: 60000 });
  if (r.code !== 0) return { pending: 1, failed: [], succeeded: 0 };
  const runs = JSON.parse(r.stdout || '[]').filter((x) => x.createdAt >= since);
  return {
    pending: runs.filter((x) => x.status !== 'completed').length,
    failed: runs.filter((x) => x.status === 'completed' && !['success', 'skipped', 'neutral'].includes(x.conclusion)).map((x) => x.url),
    // the run on the new tag is the delivery
    delivered: runs.some((x) => x.status === 'completed' && x.conclusion === 'success' && x.event === 'push'),
    total: runs.length,
  };
}

module.exports = {
  async flow({ repo = '', channel = 'latest', kind = 'advised' }, corral) {
    const p = await plan(corral, channel, kind);
    return view(p, await corral.storage.get('run'), { repo, channel, kind });
  },

  async release({ target, channel = 'latest', kind = 'patch', version = '', repo = '' }, corral) {
    if (version && !/^\d+\.\d+\.\d+(-(alpha|beta|rc)\.\d+)?$/.test(version)) throw new Error(`version ${version}: x.y.z or x.y.z-rc.N`);
    const p = await plan(corral, channel, kind === 'advised' ? 'advised' : kind);
    const row = p.rows.find((r) => r.name === target);
    if (!row) throw new Error(`${target} is not in the flow`);
    if (!row.cloned) throw new Error(`${target} is not cloned`);
    row.bump = kind === 'advised' ? row.advised || 'patch' : kind;
    await dispatch(corral, row, channel, version);
    corral.out(`${target}: pipeline dispatched (${version || predict(row.latest, row.bump, channel)}, release=${row.bump}, channel=${channel})`, 'ok');
    return view(await plan(corral, channel), await corral.storage.get('run'), { repo, channel, kind: 'advised' });
  },

  async reset({ repo = '', channel = 'latest', kind = 'advised' }, corral) {
    await corral.storage.set('run', null);
    return view(await plan(corral, channel, kind), null, { repo, channel, kind });
  },

  async run({ channel = 'latest', kind = 'advised', only = '', repo = '' }, corral) {
    const started = Date.now();
    const saved = await corral.storage.get('run');
    if (saved) { channel = saved.channel; kind = saved.kind || 'advised'; } // a run resumes with what it started with
    const p = await plan(corral, channel, kind);
    const wanted = only ? new Set(only.split(',').map((x) => x.trim()).filter(Boolean)) : null;
    const state = saved || { wave: 0, done: [], versions: {}, dispatched: {}, channel, kind };
    for (; state.wave < p.waves.length; state.wave++) {
      const rows = p.rows.filter((r) => r.wave === state.wave && r.cloned && r.enabled && r.next && !state.done.includes(r.name) && (!wanted || wanted.has(r.name)));
      if (!rows.length) continue;
      // dispatch what this wave has not started yet
      for (const row of rows) {
        if (state.dispatched[row.name]) continue;
        state.dispatched[row.name] = await dispatch(corral, row, channel);
        state.versions[row.name] = row.next;
        corral.out(`wave ${state.wave + 1} · ${row.name}: pipeline dispatched for ${row.next}`, 'info');
        await corral.storage.set('run', state);
      }
      // wait until every run of the wave is finished and delivered
      for (;;) {
        let waiting = 0;
        for (const row of rows) {
          if (state.done.includes(row.name)) continue;
          const s = await runsSince(corral, row, state.dispatched[row.name]);
          if (s.failed.length) {
            state.failed = row.name;
            await corral.storage.set('run', state);
            corral.out(`${row.name}: the pipeline failed (${s.failed[0]}). The flow stops here: fix it, then resume.`, 'bad');
            return view(p, state, { repo, channel, kind });
          }
          if (!s.pending && s.delivered) { state.done.push(row.name); corral.out(`${row.name}: ${row.next} delivered`, 'ok'); await corral.storage.set('run', state); }
          else waiting++;
        }
        if (!waiting) break;
        if (Date.now() - started > BUDGET_MS) {
          await corral.storage.set('run', state);
          corral.out(`Still running (wave ${state.wave + 1}). Resume the flow in a moment: it goes on from here.`, 'warn');
          return view(p, state, { repo, channel, kind });
        }
        await sleep(20000);
      }
      delete state.failed;
      await corral.storage.set('run', state);
    }
    corral.out(`The ecosystem is released: ${state.done.length} repositories.`, 'ok');
    await corral.storage.set('run', null);
    return view(await plan(corral, channel, kind), null, { repo, channel, kind });
  },
};
