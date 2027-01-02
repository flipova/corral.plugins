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
 *
 * Before a release, the review (review.cjs): for each repository, the variables and secrets of the environment of
 * the channel, what the vault holds and what the forge has, from the same reading as Vault and forge, and its Stripe
 * catalogue when it has one. Each gap can be
 * filled (straight into the vault, through Corral) or published from there; the release goes on when the reader
 * chooses, complete or not.
 */
const merging = require('./merge.cjs');
const { review: reviewOf, environmentsOf } = require('./review.cjs');

const WORKFLOW = 'release.yml';
const BUDGET_MS = 8 * 60 * 1000; // a command of a plugin has ten minutes: the flow stops before, and resumes

const BEAT_MS = 60 * 1000; // a run whose last sign is older is followed by nobody any more
const timing = { poll: 8000, busy: 15000, calm: 20000 }; // between two looks at the forge: a few, many, or only approvals to wait for
const NO_RUN_MS = 3 * 60 * 1000; // dispatched, and still no run on the forge
const NO_TAG_MS = 2 * 60 * 1000; // the pipeline ended well, and no run on a new tag followed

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

const RANK = { alpha: 1, beta: 2, rc: 3, latest: 4 };
const preOf = (tag) => /\d+\.\d+\.\d+-(alpha|beta|rc)\.\d+$/.exec(tag || '')?.[1] || '';

/**
 * What the pipeline of a repository is asked for (its input `release`), or '' when there is nothing to release. Its last
 * version is a pre-release and the channel is a later one (rc, then latest): that version is promoted, with no commit
 * needed, and keeps its number (1.5.0-rc.1 gives 1.5.0). On its own channel it goes on (rc.1, rc.2) when something changed.
 */
function stepOf(info, channel, kind = 'advised') {
  if (!info || info.error) return '';
  const pre = preOf(info.latest), promoted = !!pre && RANK[channel] > RANK[pre];
  if (kind !== 'advised') return info.commits || !info.latest ? kind : promoted ? 'next' : '';
  const advised = advisedOf(info);
  return promoted ? 'next' : pre === channel && advised ? 'next' : advised;
}

/** The dependencies that matter: one reached through another dependency is implied. */
function direct(nodes) {
  const deps = Object.fromEntries(nodes.map((n) => [n.name, n.deps]));
  const reach = (n, seen = new Set()) => { for (const d of deps[n] || []) if (!seen.has(d)) { seen.add(d); reach(d, seen); } return seen; };
  return Object.fromEntries(nodes.map((n) => [n.name, n.deps.filter((d) => !n.deps.some((o) => o !== d && reach(o).has(d)))]));
}

const INFO_TTL = 10 * 60 * 1000; // what each repository would release, kept ten minutes (Refresh reads it again)

/** Runs `fn` on every item, `n` at a time. */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

/** The release information of one repository, with only the tags the forge has (see onForge). */
async function infoOf(corral, n) {
  try {
    const info = await corral.release(n.name);
    return (await onForge(corral, n.dir, info).catch(() => null)) || info;
  } catch (e) {
    return { error: e.message };
  }
}

/**
 * What every repository would release, read eight at a time and kept (storage `infos`, ten minutes): opening the flow
 * or changing its channel answers at once. `fresh` reads everything again; `only` reads again these repositories.
 */
async function infosOf(corral, linked, { fresh = false, only = [], kept = false } = {}) {
  const saved = (await corral.storage.get('infos')) || null;
  const usable = !fresh && saved && (kept || Date.now() - saved.at < INFO_TTL) ? saved : null;
  const data = { ...(usable?.data || {}) };
  const todo = linked.filter((n) => n.cloned && n.enabled && (!(n.name in data) || only.includes(n.name)));
  if (todo.length) {
    await corral.out(`Reading ${todo.length} ${todo.length === 1 ? 'repository' : 'repositories'}…`, 'dim');
    const read = await pool(todo, 8, (n) => infoOf(corral, n));
    todo.forEach((n, i) => (data[n.name] = read[i]));
  }
  const at = usable && !todo.length ? usable.at : todo.length === linked.filter((n) => n.cloned && n.enabled).length || !usable ? Date.now() : usable.at;
  await corral.storage.set('infos', { at, data });
  return { data, at };
}

async function plan(corral, channel = 'latest', kind = 'advised', options = {}) {
  const eco = await corral.ecosystem();
  if (eco.problems?.length) throw new Error('repos.deps.txt: ' + eco.problems.slice(0, 3).join(' · '));
  const linked = eco.nodes.filter((n) => !n.isolated);
  const { data: infos, at } = await infosOf(corral, linked, options);
  const rows = linked.map((n) => {
    const info = n.cloned && n.enabled ? infos[n.name] : undefined;
    const advised = stepOf(info, channel);
    // advised: only what changed, or what is still a pre-release; a kind chosen for all: what has commits since its last version
    const bump = stepOf(info, channel, kind);
    return { ...n, latest: info?.latest || '', commits: info?.commits || 0, advised, bump, next: bump && info && !info.error ? predict(info.latest, bump, channel) : '', error: info?.error || '', localOnly: info?.localOnly || [] };
  });
  const runners = await runnersOf(corral, rows, { fresh: !!options.fresh }).catch(() => null);
  return { eco, rows, waves: eco.waves, at, runners };
}

/** x.y.z(-pre.n) compared as versions, whatever the prefix (v, @scope/name@). */
function compareTags(a, b) {
  const p = (t) => { const m = /(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?$/.exec(t) || []; return [+m[1] || 0, +m[2] || 0, +m[3] || 0, m[4] ? ['alpha', 'beta', 'rc'].indexOf(m[4]) : 9, +m[5] || 0]; };
  const x = p(a), y = p(b);
  for (let i = 0; i < 5; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/**
 * The release information with only the tags the forge has: when the latest tag of the clone was never pushed, the
 * latest is the forge's, the commits are counted since it, and the tags of the clone alone are named (localOnly).
 * Unchanged when the forge cannot be read (offline: the clone is all there is).
 */
async function onForge(corral, dir, info) {
  if (!info?.latest) return null;
  let remote;
  if ((info.tags || []).some((t) => typeof t.onForge === 'boolean')) remote = new Set(info.tags.filter((t) => t.onForge || t.remoteOnly).map((t) => t.name));
  else {
    // a Corral that does not say which tags the forge has: asked once here
    const r = await corral.exec('git', ['ls-remote', '--tags', '--refs', 'origin'], { cwd: dir, timeout: 20000 });
    if (r.code !== 0) return null;
    remote = new Set(String(r.stdout || '').split('\n').map((l) => l.split('\t')[1]?.replace(/^refs\/tags\//, '')).filter(Boolean));
  }
  const series = (info.tags || []).filter((t) => t.series).map((t) => t.name);
  const localOnly = series.filter((t) => !remote.has(t));
  if (!localOnly.includes(info.latest)) return localOnly.length ? { ...info, localOnly } : null;
  const latest = series.filter((t) => remote.has(t)).sort(compareTags).at(-1) || '';
  const range = latest ? `${latest}..HEAD` : 'HEAD';
  const c = await corral.exec('git', ['rev-list', '--count', '--no-merges', range], { cwd: dir, timeout: 20000 });
  const commits = c.code === 0 ? Number(String(c.stdout).trim()) || 0 : info.commits;
  return { ...info, latest, commits, localOnly };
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

const RUNNER_TTL = 60 * 1000;

/**
 * Where the pipelines of the repositories to release will run: the variable CORRAL_RUNS_ON (of the repository, else
 * of the organization) sends them to a self-hosted runner, and then a job only starts when one is online. Read with
 * Corral from the forge (kept one minute): { selfHosted: [names], online, busy, total, known } ; known false when the forge cannot say.
 */
async function runnersOf(corral, rows, { fresh = false } = {}) {
  const repos = rows.filter((r) => r.cloned && r.enabled && r.next);
  if (!repos.length) return null;
  const saved = await corral.storage.get('runners');
  if (!fresh && saved && Date.now() - saved.at < RUNNER_TTL && saved.key === repos.map((r) => r.name).join(',')) return saved.value;
  if (!corral.forge) return null;
  const variable = async (repo, route) => (await corral.forge.call(repo, route).catch(() => null))?.value || '';
  const orgValue = await variable(repos[0].name, '/org/actions/variables/CORRAL_RUNS_ON');
  const values = await pool(repos, 6, async (r) => (await variable(r.name, '/actions/variables/CORRAL_RUNS_ON')) || orgValue);
  const selfHosted = repos.filter((_, i) => /self-hosted/.test(values[i])).map((r) => r.name);
  let value = { selfHosted, online: 0, busy: 0, total: 0, known: true };
  if (selfHosted.length) {
    const list = (await corral.forge.call(selfHosted[0], '/org/actions/runners?per_page=100').catch(() => null))
      || (await corral.forge.call(selfHosted[0], '/actions/runners?per_page=100').catch(() => null));
    if (!Array.isArray(list?.runners)) value.known = false;
    else {
      // the runners that carry every label asked: a Windows runner, or one of another use, takes none of these jobs
      const asked = (() => { try { return [].concat(JSON.parse(values.find((v) => /self-hosted/.test(v)))).map((x) => String(x).toLowerCase()); } catch { return []; } })();
      const runners = list.runners.filter((x) => !Array.isArray(x.labels) || asked.every((l) => x.labels.some((y) => String(y.name).toLowerCase() === l)));
      value = { ...value, total: runners.length, online: runners.filter((x) => x.status === 'online').length, busy: runners.filter((x) => x.status === 'online' && x.busy).length };
    }
  }
  await corral.storage.set('runners', { at: Date.now(), key: repos.map((r) => r.name).join(','), value });
  return value;
}

/** The warning of the runner, for the flow and before a dispatch; '' when the pipelines will start. */
function runnerWarning(rn, only) {
  if (!rn?.selfHosted?.length) return '';
  const names = only ? rn.selfHosted.filter((n) => only.includes(n)) : rn.selfHosted;
  if (!names.length) return '';
  const who = names.length === 1 ? names[0] : `${names.length} repositories`;
  if (!rn.known) return `${who} run${names.length === 1 ? 's' : ''} on a self-hosted runner (CORRAL_RUNS_ON) and the forge does not say whether one is online (reading the runners needs an admin token): if none is started, the pipeline waits in the queue.`;
  if (!rn.online) return `${who} run${names.length === 1 ? 's' : ''} on a self-hosted runner (CORRAL_RUNS_ON) and none is online: the pipeline waits in the queue until one starts. Start it (Runners plugin, Start) or send the pipelines to the machines of the forge (Runners, Use).`;
  if (rn.busy >= rn.online) return `Every self-hosted runner is busy (${rn.busy}/${rn.online}): ${who} wait${names.length === 1 ? 's' : ''} for one to be free. Runners > Runners on this computer adds some (the number recommended for this computer is given there).`;
  return '';
}

const short = (v) => String(v || '').replace(/^.*@(?=\d)/, '');
const live = (corral) => !!corral.features?.includes('graph-live');
const alive = (state) => !!state?.beat && Date.now() - state.beat < BEAT_MS;
const ago = (iso) => { const m = Math.max(0, Math.floor((Date.now() - Date.parse(iso || '')) / 60000)); return Number.isFinite(m) && m ? (m < 120 ? ` ${m} min` : ` ${Math.floor(m / 60)} h`) : ''; };
const SAID = { ok: () => '', queued: (x) => `in the queue${ago(x.since)}`, run: (x) => `running${ago(x.since)}`, wait: (x) => `to approve${ago(x.since)}`, bad: () => 'failed' };
/** The state of a card of the graph (Corral draws it: green check, turning arc, bars, cross). */
const MARK = { ok: 'ok', queued: 'wait', run: 'run', wait: 'wait', bad: 'bad' };

function view(p, state, { repo, channel, kind, last = null, next = null }) {
  const keep = direct(p.rows);
  const status = { ...(state?.status || {}) };
  for (const n of state?.done || []) status[n] = { ...status[n], state: 'ok' };
  for (const n of [].concat(state?.failed || [])) status[n] = { ...status[n], state: 'bad' };
  const versions = { ...(state ? {} : last?.versions), ...(state?.versions || {}) };
  // the last run is over: what it delivered keeps its check until there is something new to release
  if (!state) for (const r of p.rows) if (last?.done?.includes(r.name) && (!r.next || last.finished)) status[r.name] = { ...last.status?.[r.name], state: 'ok' };
  const waits = Object.entries(status).filter(([, x]) => x.state === 'wait');
  const running = Object.values(status).filter((x) => ['run', 'queued', 'wait'].includes(x.state)).length;
  const nodes = [{ id: 'start', label: 'Start', kind: 'trigger', group: 'start', detail: { what: `${p.waves.length} waves · channel ${channel} · ${kind === 'advised' ? 'advised version per repository' : kind}`, how: state ? `In progress: ${state.done.length} released, ${running} running${state.failed?.length ? `, failed: ${[].concat(state.failed).join(', ')}` : ''}` : 'One click: the keys checked (and asked when missing), then each repository as soon as what it needs is delivered.' } }];
  const groups = [{ id: 'start', label: '' }, ...p.waves.map((_, i) => ({ id: `w${i}`, label: `Wave ${i + 1}` })), { id: 'end', label: '' }];
  const edges = [];
  for (const r of p.rows) {
    const st = status[r.name];
    const done = st?.state === 'ok', failed = st?.state === 'bad';
    const sub = !r.cloned ? 'not cloned' : r.error ? r.error.slice(0, 40) : r.next ? `${r.latest || 'no version'} → ${r.next} · ${!r.commits && preOf(r.latest) ? 'promoted' : `${r.commits} commit(s)`}` : `${r.latest || 'no version'} · nothing new`;
    const local = r.localOnly?.length ? `Only in this clone, never pushed: ${r.localOnly.join(', ')} (not counted; the version goes on from the forge)` : '';
    nodes.push({
      id: r.name, label: r.name, group: `w${r.wave}`,
      kind: r.next && r.cloned ? 'step' : 'skip',
      stage: failed ? 'security' : done ? 'docs' : r.next ? 'deliver' : 'verify',
      sub: done ? `released ${short(versions[r.name])}`.trim() : st ? SAID[st.state](st) : sub,
      ...(st ? { state: MARK[st.state] } : {}),
      detail: {
        what: [r.kind !== 'other' ? r.kind : '', r.note].filter(Boolean).join(' · ') || r.name,
        how: [...(st?.why ? [st.why] : []), ...(local ? [local] : []), `Needs: ${r.deps.join(', ') || 'nothing in the ecosystem'}`, `Needed by: ${r.dependents.join(', ') || 'nothing'}`, r.next ? `Next: ${r.next} (${r.bump}${r.advised && r.advised !== r.bump ? `, advised ${r.advised}` : ''}, ${r.commits} commit(s) since ${r.latest || 'the start'})` : 'Nothing to release', `Pipeline: ${WORKFLOW}, dispatched with release=${r.bump || r.advised || 'patch'} channel=${channel}`].join('\n'),
        url: st?.url || r.url || undefined,
      },
      actions: r.cloned ? [
        { label: r.next ? `Release ${r.next}` : 'Release…', command: 'release', args: { target: r.name }, fields: fields(channel, r.bump || r.advised || 'patch', { exact: true }), confirm: `First the review of the variables and secrets of ${r.name}, then its pipeline (${WORKFLOW}).` },
        { label: 'Variables and secrets', command: 'review', args: { target: r.name, channel } },
        ...(r.localOnly?.length ? [{ label: `Delete the local tag${r.localOnly.length > 1 ? 's' : ''} ${r.localOnly.join(', ')}`, command: 'droptags', args: { target: r.name, channel }, confirm: `Delete from this clone the tag(s) the forge does not have: ${r.localOnly.join(', ')}. Nothing changes on the forge.` }] : []),
      ] : [],
    });
    if (r.wave === 0) edges.push(['start', r.name]);
    for (const d of keep[r.name]) edges.push([d, r.name]);
    if (!r.dependents.length) edges.push([r.name, 'end']);
  }
  nodes.push({ id: 'end', label: 'Ecosystem released', kind: 'trigger', group: 'end', detail: { what: 'Every wave delivered' } });
  const toRelease = p.rows.filter((r) => r.next && r.cloned).length;
  // a pre-release everywhere, and nothing more on this channel: what comes next is the stable versions
  const ready = state || channel === 'latest' || (toRelease && !last?.finished) ? 0 : p.rows.filter((r) => r.cloned && preOf((last?.finished && last.versions?.[r.name]) || r.latest)).length;
  return {
    view: {
      kind: 'graph', title: 'Release flow of the ecosystem', repo, nodes, edges, groups, ...place(p.rows, keep, p.waves),
      problems: [
        waits.length ? `Waiting for your approval on the forge: ${waits.map(([n]) => n).join(', ')}. Nothing goes on until it is given: choose the card, Open on the forge, Review deployments.` : '',
        ...Object.entries(status).filter(([, x]) => x.state === 'bad').map(([n, x]) => `${n}: ${x.why || 'its pipeline failed'}`),
        runnerWarning(p.runners),
      ].filter(Boolean),
      ...(next ? { next } : {}),
      notes: [p.at ? `read at ${new Date(p.at).toTimeString().slice(0, 5)}` : '', `channel ${channel}`, kind === 'advised' ? 'advised versions' : `${kind} for all`, `${toRelease} repositories to release`, state ? `run in progress (${state.done.length} released${state.names ? ` of ${state.names.length}` : ''})` : '', next ? 'followed live' : '', p.eco.isolated.length ? `${p.eco.isolated.length} not linked yet (not in the flow)` : ''].filter(Boolean),
      legend: { deliver: 'to release', verify: 'nothing new', docs: 'released', security: 'failed' },
      actions: [
        ready ? { label: `Release the stable versions (${ready})`, command: 'run', kind: 'primary', icon: 'rocket', args: { channel: 'latest', kind: 'advised' }, confirm: `The ${ready} pre-release(s) become stable versions on the channel latest: they go to production, in the order of the dependencies. The variables and secrets are checked first.` } : null,
        state && alive(state) ? null : { label: state ? 'Resume the run' : 'Release the ecosystem', command: 'run', ...(ready ? {} : { kind: 'primary' }), icon: 'rocket', fields: state ? null : fields(channel, kind), args: state ? { channel: state.channel, kind: state.kind } : {}, confirm: state ? `Resume the run on the channel ${state.channel}?` : 'The variables and secrets of every repository are checked first (what is missing is asked once, written into the vault and sent to the forge), then each repository is released as soon as what it needs is delivered, several at once.' },
        state ? { label: 'Forget the run', command: 'reset', args: { channel, kind }, icon: 'x' } : null,
        { label: 'Channel and version', command: 'flow', fields: fields(channel, kind), icon: 'tag' },
        { label: 'Pull requests in order', command: 'prs', args: {}, icon: 'pr' },
        { label: 'Refresh', command: 'flow', args: { channel, kind, fresh: '1' }, icon: 'refresh' },
        ...(runnerWarning(p.runners) ? [{ label: 'Runners', command: 'runners', args: {}, icon: 'server' }] : []),
      ].filter(Boolean),
    },
  };
}

/** Starts the pipeline of one repository on its default branch, through the forge; returns the time of the dispatch (to find its runs). */
async function dispatch(corral, row, channel, version = '') {
  const at = new Date(Date.now() - 5000).toISOString();
  const repo = await corral.forge.call(row.name, '/').catch(() => null);
  const ref = repo?.default_branch || 'main';
  const inputs = { release: row.bump || row.advised || 'patch', channel, ...(version ? { version } : {}) };
  try { await corral.forge.call(row.name, `/actions/workflows/${WORKFLOW}/dispatches`, { method: 'POST', body: { ref, inputs } }); } catch (e) {
    throw new Error(`${row.name}: ${String(e.message || e).slice(0, 300)}`);
  }
  return at;
}

/**
 * Where the release of a repository stands, from the runs of its pipeline since its dispatch (and those on its tag):
 * { state: queued | run | wait (an approval is asked on the forge) | ok | bad, url, since, why, id, tagged }. A forge that
 * does not answer changes nothing (null). `after`: failures seen before that time were tried again since.
 */
async function statusOf(corral, row, since, { tag = '', after = '' } = {}) {
  const r = await corral.forge.call(row.name, `/actions/workflows/${WORKFLOW}/runs?per_page=20`).catch(() => null);
  if (!Array.isArray(r?.workflow_runs)) return null;
  const onTag = (x) => x.event === 'push' || /\d+\.\d+\.\d+/.test(x.head_branch || '');
  const runs = r.workflow_runs.filter((x) => (x.created_at || '') >= since || (tag && x.head_branch === tag));
  const said = (state, x, more = {}) => ({ state, url: x?.html_url || '', since: x?.run_started_at || x?.created_at || since, ...more });
  const over = runs.filter((x) => x.status === 'completed');
  const failed = over.find((x) => !['success', 'skipped', 'neutral'].includes(x.conclusion) && !(after && (x.updated_at || '') <= after));
  if (failed) return said('bad', failed, { id: failed.id, tagged: onTag(failed), why: onTag(failed) ? 'the delivery failed (Resume runs its failed jobs again, or releases the fix)' : 'the pipeline failed' });
  const asked = runs.find((x) => x.status === 'waiting');
  if (asked) return said('wait', asked, { since: asked.updated_at || asked.created_at, why: 'An approval is asked on the forge before it delivers.' });
  const going = runs.filter((x) => x.status !== 'completed');
  if (going.length) return said(going.some((x) => x.status === 'in_progress') ? 'run' : 'queued', going[0]);
  // the run on the new tag is the delivery: pushed by the pipeline, or dispatched on the tag (its branch is a version)
  const delivered = over.find((x) => x.conclusion === 'success' && onTag(x));
  if (delivered) return said('ok', delivered);
  if (after && over.some((x) => (x.updated_at || '') <= after)) return said('queued', over[0], { since: after });
  if (!runs.length) return Date.now() - Date.parse(since) > NO_RUN_MS ? said('bad', null, { why: 'no run started on the forge' }) : said('queued', null);
  const last = over.map((x) => x.updated_at || '').sort().at(-1);
  return last && Date.now() - Date.parse(last) > NO_TAG_MS ? said('bad', over[0], { why: 'the pipeline ended without a new version: nothing was delivered' }) : said('run', over[0]);
}

/** Reads where every repository of a run stands, side by side, into its state; says what changed. */
async function track(corral, rows, state) {
  state.status ||= {};
  await pool(rows.filter((r) => state.dispatched[r.name] && !state.done.includes(r.name) && !state.failed.includes(r.name)), 8, async (row) => {
    const st = await statusOf(corral, row, state.dispatched[row.name], { tag: state.versions[row.name], after: state.retried?.[row.name] });
    if (!st) return;
    const was = state.status[row.name]?.state;
    state.status[row.name] = st;
    if (st.state === 'ok') {
      state.done.push(row.name);
      await corral.out(`${row.name}: ${state.versions[row.name] || ''} delivered`, 'ok');
    } else if (st.state === 'bad') {
      state.failed.push(row.name);
      await corral.out(`${row.name}: ${st.why}${st.url ? ` (${st.url})` : ''}; what needs it waits, the others go on.`, 'bad');
    } else if (st.state === 'wait' && was !== 'wait') await corral.out(`${row.name}: waits for your approval on the forge (${st.url})`, 'warn');
  });
}

/** Everything of a run is delivered: it is over, and what it released keeps its check. */
async function finish(corral, state) {
  const last = { done: state.done, versions: state.versions, status: state.status, at: Date.now() };
  await corral.storage.set('last', last);
  await corral.storage.set('run', null);
  await corral.storage.set('infos', null);
  return { ...last, finished: true };
}

/**
 * A run taken up again: what failed on its tag has its failed jobs run again (the version exists already), unless there
 * are commits since that tag; what failed before its tag is dispatched again. A delivery run again by hand on the forge
 * and that passed counts as delivered.
 */
async function recover(corral, rows, state) {
  for (const row of rows) {
    const n = row.name;
    if (state.done.includes(n) || (state.dispatched[n] && !state.failed.includes(n)) || !(state.failed.includes(n) || state.versions[n])) continue;
    const tag = state.versions[n];
    const since = state.dispatched[n] || '9999';
    state.failed = state.failed.filter((x) => x !== n);
    const st = tag ? await statusOf(corral, row, since, { tag }) : null;
    if (st?.state === 'ok' || (st?.tagged && !(row.next && row.latest === tag))) {
      state.dispatched[n] = since === '9999' ? new Date().toISOString() : since;
      if (st.state !== 'ok') {
        const at = new Date().toISOString();
        const again = await corral.forge.call(n, `/actions/runs/${st.id}/rerun-failed-jobs`, { method: 'POST' }).then(() => true, (e) => corral.out(`${n}: not run again (${String(e.message || e).slice(0, 160)})`, 'warn'));
        if (again === true) { (state.retried ||= {})[n] = at; await corral.out(`${n}: the failed jobs of ${tag} run again`, 'info'); }
      }
      continue;
    }
    if (st && ['run', 'queued', 'wait'].includes(st.state) && st.url) { state.dispatched[n] = since; continue; }
    delete state.dispatched[n]; delete state.versions[n]; delete state.status?.[n];
    if (row.next) state.rows[n] = { bump: row.bump, next: row.next };
  }
}

const VAULT = { set: 'in the vault', missing: 'no value', choose: 'to choose: several values' };
const GITHUB = { published: 'published', missing: 'missing on the forge', different: 'other value', none: 'nothing', unknown: 'not read' };
/** What the vault has and the forge lacks, or has with another value. */
const toSend = (x) => x.vault === 'set' && ['missing', 'different'].includes(x.github);

/** The review as a table: each line its gap and what to do about it, then the release itself (complete or not). */
function reviewView(results, ctx) {
  const rows = [];
  for (const r of results) {
    for (const x of r.rows) {
      const fill = x.vault === 'choose' ? [{ label: 'Choose the value', icon: 'config', command: 'vault', args: { repo: r.repo } }] : x.vault !== 'set'
        ? [{ label: 'Fill', icon: 'edit', command: 'fill', args: { repo: r.repo, scope: x.scope, key: x.key, env: x.env, secret: x.kind === 'secret' ? '1' : '', note: x.note, url: x.url }, confirm: `${x.key} · ${x.scope} · ${x.env}${x.note ? ` · ${x.note}` : ''}`, fields: [{ id: 'value', label: `${x.key} (${x.env})`, type: x.kind === 'secret' ? 'password' : 'text', placeholder: 'empty: added as "to fill"' }] }]
        : [];
      const publish = toSend(x) ? [{ label: 'Publish', icon: 'upload', command: 'publish', args: { repo: r.repo, env: x.env, key: x.key } }] : [], open = x.vault !== 'set' || toSend(x);
      rows.push({
        id: `${r.repo}|${x.key}|${x.env}`,
        tone: x.blocking ? 'bad' : open && !x.optional ? 'warn' : 'ok',
        url: x.url || undefined, urlTitle: x.url ? `Where to find it: ${x.url}` : undefined,
        facets: { state: [x.blocking ? 'blocking' : open ? 'optional' : 'ready'], repo: r.repo },
        actions: [...fill, ...publish],
        cells: {
          key: { text: x.key, kind: 'code', sub: x.note || '' },
          repo: r.repo,
          env: x.env,
          kind: { text: x.kind === 'secret' ? 'Secret' : 'Plain', kind: 'tag' },
          vault: x.vault === 'set' ? { text: '••••••', kind: 'dots' } : { text: VAULT[x.vault], tone: x.optional ? 'warn' : 'bad' },
          github: { text: GITHUB[x.github], tone: ['missing', 'different'].includes(x.github) ? (x.optional || x.github === 'different' ? 'warn' : 'bad') : x.github === 'published' ? 'ok' : '' },
        },
      });
    }
    if (r.stripe) {
      const key = r.rows.find((x) => x.key === 'STRIPE_API_KEY');
      rows.push({
        id: `${r.repo}|stripe`,
        tone: r.stripe.error ? 'bad' : key && key.vault !== 'set' ? 'warn' : 'info',
        facets: { state: [r.stripe.error ? 'blocking' : 'ready'], repo: r.repo },
        actions: r.stripe.error ? [] : [
          { label: 'What Stripe lacks', icon: 'search', command: 'stripe', args: { repo: r.repo, env: r.env.vault, apply: '' } },
          { label: 'Inject into Stripe', icon: 'upload', command: 'stripe', args: { repo: r.repo, env: r.env.vault, apply: '1' }, confirm: `Create or update in Stripe (${r.env.vault}) the products, prices and webhook of supabase/stripe/catalog.csv of ${r.repo}. The pipeline also does it on delivery.` },
        ],
        cells: {
          key: { text: 'Stripe catalogue', kind: 'code', sub: r.stripe.error || `${r.stripe.products} products, ${r.stripe.prices} prices in dollars and euros (supabase/stripe/catalog.csv); the database copies Stripe` },
          repo: r.repo, env: `${r.env.vault} (${r.env.github})`, kind: { text: 'Stripe', kind: 'tag' },
          vault: key ? (key.vault === 'set' ? 'STRIPE_API_KEY in the vault' : { text: 'STRIPE_API_KEY not in the vault', tone: 'warn' }) : '·',
          github: 'injected on delivery',
        },
      });
    }
  }
  const all = results.flatMap((r) => r.rows);
  const blocking = all.filter((x) => x.blocking).length;
  const optionalGaps = all.filter((x) => !x.blocking && (x.vault !== 'set' || toSend(x))).length;
  const unread = results.filter((r) => !r.read).map((r) => `${r.repo}: the forge was not read (${r.why})`);
  return {
    view: {
      kind: 'table', title: 'Review before the release', icon: 'lock',
      notes: [
        `${results.length} ${results.length === 1 ? 'repository' : 'repositories'} · channel ${ctx.channel}`,
        blocking ? `${blocking} to complete` : 'nothing missing',
        optionalGaps ? `${optionalGaps} that can wait` : '',
        `${all.length - blocking - optionalGaps} ready`,
      ].filter(Boolean),
      filters: [
        { id: 'state', label: 'State', options: [{ value: 'blocking', label: 'to complete' }, { value: 'optional', label: 'can wait' }, { value: 'ready', label: 'ready' }] },
        { id: 'repo', label: 'Repository', options: results.map((r) => ({ value: r.repo, label: r.repo })) },
      ],
      columns: [{ id: 'key', label: 'Key', mono: true }, { id: 'repo', label: 'Repository' }, { id: 'env', label: 'Environment' }, { id: 'kind', label: 'Kind' }, { id: 'vault', label: 'Vault', state: true }, { id: 'github', label: 'Forge', state: true }],
      rows,
      problems: unread.slice(0, 6),
      empty: 'Nothing to review: these repositories need no variable nor secret.',
      actions: [
        { label: blocking ? `${ctx.label} anyway` : ctx.label, command: ctx.command, kind: blocking ? undefined : 'primary', icon: 'rocket', args: { ...ctx.args, reviewed: '1' }, confirm: blocking ? `${blocking} key(s) are still missing: the pipeline may fail or deliver without them. Release anyway?` : undefined },
        { label: 'Read again', command: 'review', icon: 'refresh', args: { fresh: '1' } },
        { label: 'Vault and forge', command: 'vault', icon: 'lock', args: {} },
        { label: 'Back to the flow', back: true, command: 'flow', icon: 'flow', args: { channel: ctx.channel } },
      ],
      foot: 'Names and states only: no value reaches this plugin. Fill writes into the vault through Corral (it asks first); Publish sends the vault to the forge with the review of Corral. The same reading as Vault and forge: the keys kept in the vault only are not listed, those that can stay empty do not block.',
    },
  };
}

/** Reviews the repositories of a release and keeps the context, so that a fill or a publish shows the review again. */
async function showReview(corral, ctx) {
  const saved = { repos: ctx.repos.map((r) => ({ name: r.name, dir: r.dir })), channel: ctx.channel, command: ctx.command, args: ctx.args, label: ctx.label };
  await corral.storage.set('review', saved);
  return reviewView(await reviewOf(corral, saved.repos, ctx.channel), saved);
}

/**
 * Before a release: the review of its repositories. What the vault holds and the forge lacks is sent at once; what the
 * vault lacks (a key that blocks) is asked in one form. Returns { view } when something must be typed, else {}.
 */
async function prepare(corral, repos, channel, ctx) {
  if (!repos.length) return {};
  const results = await reviewOf(corral, repos, channel, { fresh: true });
  for (const r of results.filter((x) => !x.read)) await corral.out(`${r.repo}: the forge was not read (${r.why}), what it holds is not checked`, 'warn');
  const waits = results.flatMap((r) => r.rows.filter((x) => x.blocking && x.vault !== 'set').map((x) => ({ repo: r.repo, scope: x.scope, key: x.key, env: x.env, secret: x.kind === 'secret', note: x.note, url: x.url, choose: x.vault === 'choose' })));
  // a shared key is asked once, whatever the number of repositories that receive it
  const ask = [...new Map(waits.map((x) => [`${x.scope}|${x.key}|${x.env}`, x])).values()].map((x) => ({ ...x, repos: waits.filter((y) => y.scope === x.scope && y.key === x.key && y.env === x.env).length }));
  if (!ask.length) {
    await sendMissing(corral, repos, channel, results);
    return {};
  }
  await corral.storage.set('prepare', { ask, repos: repos.map((r) => ({ name: r.name, dir: r.dir })), channel, command: ctx.command, args: ctx.args });
  return {
    view: {
      kind: 'table', title: 'Before the release', icon: 'lock',
      notes: [`${ask.length} value(s) the pipelines read and the vault does not have`, `${repos.length} ${repos.length === 1 ? 'repository' : 'repositories'} · channel ${channel}`],
      columns: [{ id: 'key', label: 'Key', mono: true }, { id: 'repo', label: 'Repository' }, { id: 'env', label: 'Environment' }, { id: 'kind', label: 'Kind' }, { id: 'note', label: 'Where to find it' }],
      rows: ask.map((x, i) => ({ id: `k${i}`, tone: 'bad', url: x.url || undefined, cells: { key: x.key, repo: x.repos > 1 ? `${x.repos} repositories` : x.repo, env: x.env, kind: x.secret ? 'Secret' : 'Plain', note: x.choose ? 'one place, several values: choose in Vault and forge' : x.note || '·' } })),
      actions: [
        { label: `Fill, send to the forge and ${ctx.label.charAt(0).toLowerCase()}${ctx.label.slice(1)}`, command: 'prepare', kind: 'primary', icon: 'rocket',
          fields: ask.map((x, i) => x.choose ? null : ({ id: `k${i}`, label: `${x.key} · ${x.repo} · ${x.env}${x.note ? ` (${x.note.slice(0, 80)})` : ''}`, type: x.secret ? 'password' : 'text', placeholder: 'empty: released without it' })).filter(Boolean) },
        { label: 'Vault and forge', command: 'vault', icon: 'lock', args: ask.length === 1 || new Set(ask.map((x) => x.repo)).size === 1 ? { repo: ask[0].repo } : {} },
        { label: 'Release without them', command: ctx.command, icon: 'play', args: { ...ctx.args, reviewed: '1' }, confirm: `${ask.length} key(s) stay missing: the pipelines that read them may fail or deliver without them.` },
        { label: 'Back to the flow', back: true, command: 'flow', icon: 'flow', args: { channel } },
      ],
      foot: 'The values go into the vault through Corral (it asks first), then to the forge by Corral, without being shown; the plugin keeps none of them.',
    },
  };
}

/** Sends to the forge, repository by repository, the keys the vault holds and the forge lacks (from the review). */
async function sendMissing(corral, repos, channel, results = null) {
  const res = results || (await reviewOf(corral, repos, channel, { fresh: true }));
  for (const r of res) {
    // each value goes with its own environment of the vault: the repository may take the one of another
    for (const env of new Set(r.rows.filter(toSend).map((x) => x.env))) {
      const keys = [...new Set(r.rows.filter((x) => toSend(x) && x.env === env).map((x) => x.key))];
      const out = await corral.forge.publish(r.repo, env, keys, `The release flow sends ${keys.join(', ')} before releasing.`).catch((e) => ({ sent: [], failed: keys.map((key) => ({ key, why: e.message })), empty: [] }));
      if (out.sent.length) await corral.out(`${r.repo}: ${out.sent.join(', ')} sent to the forge (${env})`, 'ok');
      for (const n of out.notes || []) await corral.out(`${r.repo}: ${n}`, 'warn');
      for (const f of out.failed) await corral.out(`${r.repo}: ${f.key} not sent (${f.why})`, 'bad');
    }
  }
}

/** The runner containers of this computer (the Runners plugin installs them): [{ name, state, count }]. */
async function localRunners(corral) {
  const ps = await corral.exec('docker', ['ps', '-a', '--filter', 'label=corral.runner=1', '--format', '{{.Names}}\t{{.State}}'], { timeout: 15000 }).catch(() => ({ code: 1 }));
  if (ps.code) return [];
  const list = String(ps.stdout || '').split('\n').filter(Boolean).map((l) => { const [name, state] = l.split('\t'); return { name, state }; });
  for (const c of list) {
    const env = await corral.exec('docker', ['inspect', '--format', '{{range .Config.Env}}{{println .}}{{end}}', c.name], { timeout: 15000 }).catch(() => ({ code: 1 }));
    c.count = Number(/CORRAL_COUNT=(\d+)/.exec(env.stdout || '')?.[1]) || 1;
  }
  return list;
}

/**
 * The pipelines go to self-hosted runners and none is online: the runner containers of this computer are started
 * (several jobs side by side each), then the forge is asked again. Said when there is nothing to start.
 */
async function wakeRunners(corral, rn, { pause = 15000 } = {}) {
  if (!rn?.selfHosted?.length || !rn.known) return;
  const local = await localRunners(corral);
  const capacity = local.reduce((n, c) => n + c.count, 0);
  if (rn.online && rn.busy < rn.online) {
    if (capacity) await corral.out(`Runners: ${rn.online} online, ${capacity} job(s) side by side on this computer`, 'dim');
    return;
  }
  const stopped = local.filter((c) => c.state !== 'running');
  if (!stopped.length) {
    if (!local.length || rn.online) await corral.out(runnerWarning(rn), 'warn');
    return;
  }
  for (const c of stopped) {
    const r = await corral.exec('docker', ['start', c.name], { timeout: 60000 }).catch(() => ({ code: 1, stderr: 'docker' }));
    await corral.out(r.code ? `${c.name}: not started (${(r.stderr || '').trim().split('\n')[0]}): is Docker running?` : `${c.name}: started (${c.count} job(s) side by side)`, r.code ? 'bad' : 'ok');
  }
  await sleep(pause);
  await corral.storage.set('runners', null);
}

module.exports = {
  reviewView, wakeRunners, statusOf, timing,

  /** The Runners plugin (its state, Start, Use): where the pipelines run. */
  async runners(_args, corral) {
    await corral.run('plugin run runners status');
  },

  /** The Vault and forge plugin (every repository, or one): the same keys, with everything that can be done about them. */
  async vault({ repo = '' }, corral) {
    await corral.run(`plugin run vault-drift check${repo ? ` --repo ${repo}` : ''}`);
  },

  /** Deletes from the clone the tags of its series that the forge does not have (never pushed), then the flow again. */
  async droptags({ target, channel = 'latest', kind = 'advised', repo = '' }, corral) {
    const p = await plan(corral, channel, kind);
    const row = p.rows.find((r) => r.name === target);
    if (!row?.localOnly?.length) throw new Error(`${target} has no tag that only this clone holds`);
    for (const tag of row.localOnly) {
      const r = await corral.exec('git', ['tag', '-d', tag], { cwd: row.dir, timeout: 15000 });
      await corral.out(r.code === 0 ? `${target}: local tag ${tag} deleted` : `${target}: ${tag} ${(r.stderr || '').trim()}`, r.code === 0 ? 'ok' : 'bad');
    }
    return view(await plan(corral, channel, kind, { only: [target] }), await corral.storage.get('run'), { repo, channel, kind });
  },

  /** The review again (after a fill or a publish), or the review of one repository named. */
  async review({ target = '', channel = '', fresh = '' }, corral) {
    const saved = await corral.storage.get('review');
    if (target) {
      const r = (await corral.fleet()).find((x) => x.name === target);
      if (!r) throw new Error(`${target} is not in the fleet`);
      const ch = channel || saved?.channel || 'latest';
      return showReview(corral, { repos: [r], channel: ch, command: 'release', args: { target, channel: ch, kind: 'advised' }, label: `Release ${target}` });
    }
    if (!saved) throw new Error('No release to review: open the flow and choose a release.');
    return reviewView(await reviewOf(corral, saved.repos, saved.channel, { fresh: fresh === '1' }), saved);
  },

  /** One value typed in the review, written into the vault by Corral (which asks first); empty: declared "to fill". */
  async fill({ repo, scope, key, env, value = '', secret = '', note = '', url = '' }, corral) {
    if (!key || !env) throw new Error('A key and an environment.');
    const r = await corral.vault.fill([{ scope: scope || repo, key, env, value: String(value).trim(), secret: secret === '1', note, url }]);
    await corral.out(`${key} · ${env}: ${r.set?.length ? 'written to the vault' : r.pending?.length ? 'declared, to fill' : 'already in the vault (kept)'}`, 'ok');
    return module.exports.review({}, corral);
  },

  /** Publish of Corral (with its review) for one repository and one environment, then the review again. */
  async publish({ repo, env, key = '' }, corral) {
    if (!repo || !(await environmentsOf(corral)).some((e) => e.id === env)) throw new Error('A repository and an environment.');
    if (key && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`${key}: not a key name`);
    await corral.run(`vault publish --repo ${repo} --env ${env}${key ? ` --only ${key}` : ''}`);
    return module.exports.review({}, corral);
  },

  /** The Stripe catalogue of a repository, in a terminal with the vault of the environment: what Stripe lacks, or written. */
  async stripe({ repo, env, apply = '' }, corral) {
    if (!repo || !(await environmentsOf(corral)).some((e) => e.id === env)) throw new Error('A repository and an environment.');
    await corral.run(`vault run --env ${env} --repo ${repo} -- node scripts/stripe-sync.mjs${apply === '1' ? ' --apply' : ''}`);
    await corral.out(`Stripe (${env}): ${apply === '1' ? 'written, see the terminal' : 'what it lacks, see the terminal'}`, 'info');
    return module.exports.review({}, corral);
  },

  async flow({ repo = '', channel = 'latest', kind = 'advised', fresh = '' }, corral) {
    if (await corral.storage.get('run')) return module.exports.watch({ repo, channel, kind, fresh }, corral);
    const p = await plan(corral, channel, kind, { fresh: fresh === '1' });
    return view(p, null, { repo, channel, kind, last: await corral.storage.get('last') });
  },

  /**
   * The run in progress as the forge says it now, read again every few seconds while the view is open. It only looks:
   * releasing what comes next is for the run itself (Release the ecosystem, Resume the run).
   */
  async watch({ repo = '', channel = 'latest', kind = 'advised', fresh = '' }, corral) {
    const state = await corral.storage.get('run');
    if (!state) return module.exports.flow({ repo, channel, kind }, corral);
    ({ channel = channel, kind = 'advised' } = state);
    const p = await plan(corral, channel, kind, { fresh: fresh === '1', kept: true });
    state.failed = [].concat(state.failed || []);
    if (!alive(state)) {
      await track(corral, p.rows, state);
      // meanwhile the run may have been forgotten, or taken up in another window: its own state is the right one
      const now = await corral.storage.get('run');
      if (now && now.id === state.id && !alive(now)) {
        if (state.names?.length && state.names.every((n) => state.done.includes(n))) return view(p, null, { repo, channel, kind, last: await finish(corral, state) });
        await corral.storage.set('run', state);
      }
    }
    const moving = alive(state) || Object.keys(state.dispatched).some((n) => !state.done.includes(n) && !state.failed.includes(n));
    return view(p, state, { repo, channel, kind, next: moving && live(corral) ? { command: 'watch', args: { repo, channel, kind }, in: timing.poll / 1000 } : null });
  },

  async release({ target, channel = 'latest', kind = 'patch', version = '', repo = '', reviewed = '' }, corral) {
    if (version && !/^\d+\.\d+\.\d+(-(alpha|beta|rc)\.\d+)?$/.test(version)) throw new Error(`version ${version}: x.y.z or x.y.z-rc.N`);
    const p = await plan(corral, channel, kind === 'advised' ? 'advised' : kind);
    const row = p.rows.find((r) => r.name === target);
    if (!row) throw new Error(`${target} is not in the flow`);
    if (!row.cloned) throw new Error(`${target} is not cloned`);
    if (reviewed !== '1') {
      // one click: its keys checked (what the forge lacks sent, what the vault lacks asked once), then the release
      const next = version || predict(row.latest, kind === 'advised' ? row.advised || 'patch' : kind, channel);
      const ready = await prepare(corral, [row], channel, { command: 'release', args: { target, channel, kind, version, repo }, label: `Release ${target} ${next}` });
      if (ready.view) return ready;
    }
    await wakeRunners(corral, p.runners);
    row.bump = kind === 'advised' ? row.advised || 'patch' : kind;
    const at = await dispatch(corral, row, channel, version);
    corral.out(`${target}: pipeline dispatched (${version || predict(row.latest, row.bump, channel)}, release=${row.bump}, channel=${channel})`, 'ok');
    const waiting = runnerWarning(await runnersOf(corral, [row], { fresh: true }).catch(() => null));
    if (waiting) corral.out(waiting, 'warn');
    // alone, it is followed like a run of one repository; during a run of the ecosystem, that run stays as it is
    if (!(await corral.storage.get('run'))) {
      const next = version ? row.latest.replace(/\d+\.\d+\.\d+(-\w+\.\d+)?$/, version) : predict(row.latest, row.bump, channel);
      await corral.storage.set('run', { id: at + target, names: [target], rows: { [target]: { bump: row.bump, next } }, done: [], failed: [], versions: { [target]: next }, dispatched: { [target]: at }, status: {}, channel, kind: 'advised' });
    }
    return module.exports.watch({ repo, channel, kind: 'advised' }, corral);
  },

  async reset({ repo = '', channel = 'latest', kind = 'advised' }, corral) {
    await corral.storage.set('run', null);
    return view(await plan(corral, channel, kind), null, { repo, channel, kind, last: await corral.storage.get('last') });
  },

  /**
   * One click: the keys of every repository to release are checked; what the vault holds and the forge lacks is sent
   * there; what the vault lacks is asked once (one form), written into the vault and sent; then each repository is
   * released as soon as the repositories it needs are delivered, several at once (the local runners are woken up).
   */
  async run({ channel = 'latest', kind = 'advised', only = '', repo = '', reviewed = '' }, corral) {
    const started = Date.now();
    const saved = await corral.storage.get('run');
    if (saved) { channel = saved.channel; kind = saved.kind || 'advised'; } // a run resumes with what it started with
    // the click reads every repository again (what it releases must be today's); after the form it was just read
    if (alive(saved)) return module.exports.watch({ repo, channel, kind }, corral); // another window runs it: looked at, never twice
    const stopped = saved && ([].concat(saved.failed || []).length || !saved.names);
    const p = await plan(corral, channel, kind, { fresh: stopped || (!saved && reviewed !== '1'), kept: !!saved });
    const wanted = only ? new Set(only.split(',').map((x) => x.trim()).filter(Boolean)) : null;
    const toRelease = p.rows.filter((r) => r.cloned && r.enabled && r.next && (!wanted || wanted.has(r.name)));
    if (!saved && reviewed !== '1') {
      const ready = await prepare(corral, toRelease, channel, { command: 'run', args: { channel, kind, only, repo }, label: `Release the ecosystem (${toRelease.length} repositories)` });
      if (ready.view) return ready;
    }
    await wakeRunners(corral, p.runners);
    const state = saved || { done: [], versions: {}, dispatched: {}, failed: [], channel, kind };
    state.id ||= String(started);
    state.failed = [].concat(state.failed || []);
    state.status ||= {};
    // what this run releases is settled when it starts: a repository whose version is out has no commit left, and still counts
    state.names ||= [...new Set([...Object.keys(state.versions), ...state.done, ...toRelease.map((r) => r.name)])];
    state.rows = { ...Object.fromEntries(p.rows.map((r) => [r.name, { bump: r.bump, next: r.next }])), ...(state.rows || {}) };
    const chosen = p.rows.filter((r) => state.names.includes(r.name));
    if (saved) await recover(corral, chosen, state);
    const names = new Set(state.names);
    const blockedBy = (r) => r.deps.filter((d) => names.has(d) && !state.done.includes(d));
    const doomed = (r, seen = new Set()) => r.deps.some((d) => state.failed.includes(d) || (!seen.has(d) && (seen.add(d), chosen.find((x) => x.name === d) && doomed(chosen.find((x) => x.name === d), seen))));
    let shown = '';
    /** Kept with a sign of life, unless the run was forgotten or replaced meanwhile: false then, and this one stops. */
    const save = async (beat = Date.now()) => {
      if ((await corral.storage.get('run'))?.id !== state.id) return false;
      state.beat = beat;
      await corral.storage.set('run', state);
      return true;
    };
    const look = async () => {
      const { view: v } = view(p, state, { repo, channel, kind });
      const sign = JSON.stringify([v.nodes.map((n) => [n.sub, n.state]), v.problems]);
      if (sign !== shown && live(corral)) await corral.show(v);
      shown = sign;
    };
    const forgotten = async () => { await corral.out('The run was forgotten: it stops here; the pipelines already started go on.', 'warn'); return module.exports.flow({ repo, channel, kind }, corral); };
    state.beat = Date.now();
    await corral.storage.set('run', state);
    for (;;) {
      // dispatch every repository whose needs are delivered, all of them at once
      for (const row of chosen) {
        if (state.dispatched[row.name] || state.done.includes(row.name) || state.failed.includes(row.name) || blockedBy(row).length || doomed(row)) continue;
        const { bump, next } = state.rows[row.name];
        try { state.dispatched[row.name] = await dispatch(corral, { ...row, bump }, channel); } catch (e) {
          state.failed.push(row.name);
          state.status[row.name] = { state: 'bad', why: `not started: ${e.message}`.slice(0, 200), url: '' };
          await corral.out(e.message, 'bad');
          continue;
        }
        state.versions[row.name] = next || row.next;
        state.status[row.name] = { state: 'queued', since: state.dispatched[row.name], url: '' };
        await corral.out(`${row.name}: pipeline dispatched for ${state.versions[row.name]}`, 'info');
        if (!(await save())) return forgotten();
      }
      await look();
      // follow what runs
      await track(corral, chosen, state);
      if (!(await save())) return forgotten();
      await look();
      const going = chosen.filter((r) => state.dispatched[r.name] && !state.done.includes(r.name) && !state.failed.includes(r.name));
      const left = chosen.filter((r) => !state.dispatched[r.name] && !state.done.includes(r.name) && !state.failed.includes(r.name) && !doomed(r));
      // a repository whose needs were just delivered starts now, without waiting for the next round
      if (left.some((r) => !blockedBy(r).length)) continue;
      if (!going.length) break; // everything is over, or nothing can move
      if (Date.now() - started > BUDGET_MS) {
        await save(0);
        // the view calls the run again by itself; an older Corral needs the button
        if (!live(corral)) await corral.out(`Still running (${state.done.length} of ${chosen.length} delivered). Resume the flow in a moment: it goes on from here.`, 'warn');
        return view(p, state, { repo, channel, kind, next: live(corral) ? { command: 'run', args: {}, in: 2 } : null });
      }
      await sleep(going.every((r) => state.status[r.name]?.state === 'wait') ? timing.calm : going.length > 6 ? timing.busy : timing.poll);
    }
    const stuck = chosen.filter((r) => !state.done.includes(r.name) && !state.failed.includes(r.name)).map((r) => r.name);
    if (state.failed.length || stuck.length) {
      await corral.out(`Released: ${state.done.length}. Failed: ${state.failed.join(', ')}${stuck.length ? `; waiting on them: ${stuck.join(', ')}` : ''}. Fix, then Resume: it goes on from there.`, 'bad');
      await save(0);
      return view(p, state, { repo, channel, kind });
    }
    await corral.out(`The ecosystem is released: ${state.done.length} repositories.`, 'ok');
    return view(p, null, { repo, channel, kind, last: await finish(corral, state) });
  },

  /** The form of the missing keys: written into the vault, sent to the forge, then the release it was for. */
  async prepare(args, corral) {
    const ctx = await corral.storage.get('prepare');
    if (!ctx) throw new Error('Nothing to prepare: start the release again.');
    const entries = ctx.ask.map((x, i) => ({ ...x, value: String(args[`k${i}`] ?? '').trim() })).filter((x) => x.value);
    if (entries.length) {
      const r = await corral.vault.fill(entries.map((x) => ({ scope: x.scope, key: x.key, env: x.env, value: x.value, secret: x.secret })));
      await corral.out(`${r.set?.length || 0} key(s) written into the vault`, 'ok');
    }
    const skipped = ctx.ask.length - entries.length;
    if (skipped) await corral.out(`${skipped} key(s) left empty: the release goes on without them`, 'warn');
    // everything the vault now holds and the forge lacks goes there, then the release
    await sendMissing(corral, ctx.repos, ctx.channel);
    return module.exports[ctx.command]({ ...ctx.args, reviewed: '1' }, corral);
  },

  /** The open pull requests of the ecosystem, and their merge in the order of the dependencies (merge.cjs). */
  prs: (args, corral) => merging.prs(args, corral),
  merge: (args, corral) => merging.merge(args, corral),
};
