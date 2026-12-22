'use strict';
/**
 * Pipeline graph: ci/ci.yml of a repository as nodes and wires, and an editor of it. Corral reads and checks the
 * contract (`corral.ci`), renders a model back to text and checks it (`corral.ciRender`), writes it after a confirmation
 * (`corral.ciWrite`). The plugin only turns the contract into a model (tracks in order, the parallel lanes of a track,
 * their steps) and the model into a graph.
 *
 * Order of the graph, as in the generated pipeline: tracks run one after the other; inside a track, lanes run side by
 * side; the security job runs next to the checks of the first track and every delivery of that track waits for it; the
 * documentation site is built after the deliveries of the first track.
 */
const how = s => (!s ? '' : s.skip !== undefined ? 'skip: ' + s.skip : s.run !== undefined ? s.run : s.script !== undefined ? s.script + (s.args ? ' ' + s.args : '') : s.use !== undefined ? s.use : '');
const mode = s => (!s ? '' : ['skip', 'run', 'script', 'use'].find(m => s[m] !== undefined) || '');
const TOP = ['kind', 'environments', 'runtimes', 'dependencies', 'image', 'env', 'services'];

/** The editable model of a contract: { top, stages: [{ name, steps, lanes?: { name: { steps } } }] }. */
function modelOf(contract) {
  const top = Object.fromEntries(TOP.filter(k => contract[k] !== undefined).map(k => [k, contract[k]]));
  const stages = contract.stages?.length ? contract.stages
    : [{ name: 'main', steps: contract.steps || {}, ...(contract.tracks && Object.keys(contract.tracks).length ? { lanes: contract.tracks } : {}) }];
  return { top, stages: JSON.parse(JSON.stringify(stages.map(s => ({ name: s.name, steps: s.steps || {}, ...(s.lanes && Object.keys(s.lanes).length ? { lanes: s.lanes } : {}) })))) };
}

function build(model, catalog) {
  const meta = Object.fromEntries(catalog.map(x => [x.id, x]));
  const order = id => { const i = catalog.findIndex(x => x.id === id); return i < 0 ? 999 : i; };
  const nodes = [], edges = [], groups = [];
  const node = (id, label, extra) => { nodes.push({ id, label, ...extra }); return id; };
  const wire = (a, b) => { for (const x of [].concat(a)) for (const y of [].concat(b)) if (x && y) edges.push([x, y]); };
  const sorted = steps => Object.entries(steps || {}).sort((a, b) => order(a[0]) - order(b[0]));
  const stepNode = (prefix, id, s, group, at) => node(prefix + id, id, { group, kind: s.skip !== undefined ? 'skip' : 'step', stage: meta[id]?.stage || 'verify', sub: mode(s) === 'use' ? s.use.replace(/^ci\/lib\//, '') : mode(s), at: { ...at, step: id }, detail: { step: id, how: how(s), mode: mode(s), what: meta[id]?.label || '', blocking: s.blocking ?? meta[id]?.blocking ?? true, fix: s.fix || '' } });
  let previous = node('trigger', 'push · pull request · tag', { kind: 'trigger', group: 'trigger', detail: { what: 'What starts the pipeline: a push, a pull request, a version tag.' } });
  groups.push({ id: 'trigger', label: '' });
  model.stages.forEach((st, si) => {
    const lanes = st.lanes && Object.keys(st.lanes).length ? Object.entries(st.lanes).map(([n, l]) => [n, { ...st.steps, ...l.steps }, l.steps]) : [[null, st.steps, null]];
    const ends = [];
    let security = null;
    if (si === 0) {
      const sec = sorted(st.steps).filter(([id]) => meta[id]?.stage === 'security');
      if (sec.length) {
        groups.push({ id: 'security', label: 'security', at: { stage: 0, lane: null, area: 'security' } });
        let last = previous;
        for (const [id, s] of sec) { const n = stepNode('security/', id, s, 'security', { stage: 0, lane: null, own: 'stage' }); wire(last, n); last = n; }
        security = last;
      }
    }
    for (const [lane, steps, own] of lanes) {
      const gid = 'g/' + st.name + '/' + (lane || '-');
      groups.push({ id: gid, label: model.stages.length > 1 || lane ? st.name + (lane ? ' · ' + lane : '') : 'checks', at: { stage: si, lane } });
      let last = previous;
      for (const [id, s] of sorted(steps).filter(([id]) => (meta[id]?.stage || 'verify') === 'verify')) { const n = stepNode(gid + '/', id, s, gid, { stage: si, lane, own: own && own[id] ? 'lane' : 'stage' }); wire(last, n); last = n; }
      const d = steps.deliver;
      const deliver = d ? stepNode(gid + '/', 'deliver', d, gid, { stage: si, lane, own: own && own.deliver ? 'lane' : 'stage' }) : node(gid + '/deliver', 'deliver', { group: gid, kind: 'skip', stage: 'deliver', sub: 'default', at: { stage: si, lane, step: 'deliver', own: 'stage' }, detail: { step: 'deliver', what: meta.deliver?.label || '', how: 'the default publication of the kind' } });
      wire(last, deliver);
      if (security) wire(security, deliver);
      ends.push(deliver);
    }
    if (si === 0 && st.steps?.docs) { groups.push({ id: 'docs', label: 'documentation', at: { stage: 0, lane: null, area: 'docs' } }); const n = stepNode('docs/', 'docs', st.steps.docs, 'docs', { stage: 0, lane: null, own: 'stage' }); wire(ends, n); }
    previous = ends;
  });
  const end = node('end', 'released', { kind: 'end', group: 'end', detail: { what: 'The version is published.' } });
  groups.push({ id: 'end', label: '' });
  wire(previous, end);
  return { nodes, edges, groups };
}

async function view(repo, corral, model, extra = {}) {
  const r = await corral.ci(repo);
  const base = { kind: 'graph', title: repo + ' · ci/ci.yml', repo, file: r.file, nodes: [], edges: [], groups: [], notes: [], editor: { plugin: 'ci-graph', preview: 'preview', apply: 'apply', state: 'layout' }, steps: r.steps, libs: r.libs || [], pos: (await corral.storage.get('pos:' + repo)) || {} };
  if (!r.file && !model) return { view: { ...base, notes: ['No ci/ci.yml in ' + repo + ': `corral ci init --repo ' + repo + '` writes one.'] } };
  if (!r.contract && !model) return { view: { ...base, problems: r.problems.map(String), legacyVersion: r.legacy || null, notes: [r.legacy ? 'ci/ci.yml is in version ' + r.legacy + ': upgrade it to version 3 to draw and edit it.' : 'ci/ci.yml has problems: fix them in the file first.'] } };
  const m = model || modelOf(r.contract);
  const g = build(m, r.steps);
  const notes = [];
  if (m.top.runtimes) notes.push('runtimes: ' + m.top.runtimes.join(', '));
  if (m.top.environments) notes.push('environments: ' + Object.entries(m.top.environments).map(([k, v]) => k + ' → ' + v).join(', '));
  return { view: { ...base, ...g, model: m, version: r.contract?.version, legacy: !!(r.contract && r.contract.version !== 3), notes, ...extra } };
}
const parseModel = text => { const m = JSON.parse(String(text || '')); if (!m || !Array.isArray(m.stages) || !m.stages.length) throw new Error('model: { stages: [...] }'); return m; };

module.exports = {
  async graph({ repo }, corral) {
    repo = String(repo || '').trim();
    if (!repo) throw new Error('repo is required');
    const v = await view(repo, corral);
    if (v.view.nodes.length) await corral.out(repo + ': ' + v.view.nodes.length + ' nodes, ' + v.view.edges.length + ' wires', 'ok');
    return v;
  },
  /** The graph of a model being edited, with the problems Corral finds in the text it would write. */
  async preview({ repo, model }, corral) {
    const m = parseModel(model);
    const r = await corral.ciRender(repo, m);
    return view(repo, corral, m, { dirty: true, problems: r.problems });
  },
  /** Writes the model into ci/ci.yml (Corral shows the change and asks first). */
  async apply({ repo, model }, corral) {
    const m = parseModel(model);
    const r = await corral.ciWrite(repo, m);
    if (!r.written) return view(repo, corral, m, { dirty: true, problems: r.problems });
    await corral.out(repo + ': ci/ci.yml written. Generate the pipeline to apply it.', 'ok');
    return view(repo, corral, null, { saved: true });
  },
  /** ci/ci.yml of version 1 or 2 rewritten in version 3 (Corral shows the change and asks), then drawn. */
  async upgrade({ repo }, corral) {
    const r = await corral.ciUpgrade(repo);
    return view(repo, corral, null, r.written ? { saved: true } : {});
  },
  async layout({ repo, pos }, corral) { await corral.storage.set('pos:' + repo, pos ? JSON.parse(pos) : null); return null; },
  build, modelOf,
};
