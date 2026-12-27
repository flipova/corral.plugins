'use strict';
/**
 * Pipeline graph: ci/ci.yml of a repository as nodes and wires, and an editor of it. Corral reads and checks the
 * contract (`corral.ci`), renders a model back to text and checks it (`corral.ciRender`), writes it after a confirmation
 * (`corral.ciWrite`). The plugin only turns the contract into a model (tracks in order, the parallel lanes of a track,
 * their steps) and the model into a graph.
 *
 * Order of the graph, as in the generated pipeline: the checks of every track, one track after the other, its lanes side
 * by side; then the security job; then, on a tag, the deliveries in the same order; the documentation is published last.
 *
 * A contract with a problem is still drawn when its tracks can be read: a step Corral does not know, or that is written
 * wrong, is shown where it stands with what is wrong, and the rest of the graph stays usable.
 */
const how = s => (!s ? '' : s.skip !== undefined ? 'skip: ' + s.skip : s.run !== undefined ? s.run : s.script !== undefined ? s.script + (s.args ? ' ' + s.args : '') : s.use !== undefined ? s.use : '');
const mode = s => (!s ? '' : ['skip', 'run', 'script', 'use'].find(m => s[m] !== undefined) || '');
const TOP = ['kind', 'environments', 'runtimes', 'gather', 'dependencies', 'image', 'env', 'services'];

/** The editable model of a contract: { top, stages: [{ name, steps, lanes?: { name: { steps } } }] }. */
function modelOf(contract) {
  const top = Object.fromEntries(TOP.filter(k => contract[k] !== undefined).map(k => [k, contract[k]]));
  const stages = contract.stages?.length ? contract.stages
    : [{ name: 'main', steps: contract.steps || {}, ...(contract.tracks && Object.keys(contract.tracks).length ? { lanes: contract.tracks } : {}) }];
  return { top, stages: JSON.parse(JSON.stringify(stages.map(s => ({ name: s.name, steps: s.steps || {}, ...(s.lanes && Object.keys(s.lanes).length ? { lanes: s.lanes } : {}) })))) };
}

/** The problems that name a step: “tracks.web.unknown step “fuzz” (…)”, “tracks.web.parallel.ios.build: …”. */
function problemsOf(problems, stage, lane, id) {
  const own = `tracks.${stage}.${lane ? `parallel.${lane}.` : ''}`, shared = `tracks.${stage}.`;
  const names = (rest) => rest.startsWith(`unknown step “${id}”`) || rest === id || new RegExp(`^${id.replace(/[^\w-]/g, '\\$&')}[.:]`).test(rest);
  return problems.filter((p) => [own, shared].some((x) => p.startsWith(x) && names(p.slice(x.length))));
}

function build(model, catalog, problems = []) {
  const meta = Object.fromEntries(catalog.map(x => [x.id, x]));
  const order = id => { const i = catalog.findIndex(x => x.id === id); return i < 0 ? 999 : i; };
  const nodes = [], edges = [], groups = [];
  const node = (id, label, extra) => { nodes.push({ id, label, ...extra }); return id; };
  const wire = (a, b) => { for (const x of [].concat(a)) for (const y of [].concat(b)) if (x && y) edges.push([x, y]); };
  // a step that is not a mapping (a half-written contract) is shown empty rather than breaking the graph
  const sorted = steps => Object.entries(steps && typeof steps === 'object' ? steps : {}).map(([id, s]) => [id, s && typeof s === 'object' && !Array.isArray(s) ? s : {}]).sort((a, b) => order(a[0]) - order(b[0]));
  const stageOf = id => meta[id]?.stage || 'verify';
  const active = s => s.skip === undefined;
  const stepNode = (prefix, id, s, group, at) => {
    const wrong = problemsOf(problems, model.stages[at.stage].name, at.lane, id);
    const sub = mode(s) === 'use' ? String(s.use).replace(/^ci\/lib\//, '') : mode(s);
    return node(prefix + id, id, { group, kind: s.skip !== undefined ? 'skip' : 'step', stage: stageOf(id), sub: wrong.length ? '⚠ ' + (meta[id] ? 'to fix' : 'unknown step') : sub, at: { ...at, step: id },
      detail: { step: id, how: how(s), mode: mode(s), what: [...wrong, meta[id]?.label || ''].filter(Boolean).join(' · '), blocking: s.blocking ?? meta[id]?.blocking ?? true, fix: s.fix || '' } });
  };
  /** Steps one after the other, from the nodes before; the node the chain ends on (the ones before when it is empty). */
  const chain = (list, from) => { let last = from; for (const n of list) { wire(last, n); last = n; } return last; };
  const many = model.stages.length > 1;
  const legs = model.stages.map(st => (st.lanes && Object.keys(st.lanes).length ? Object.entries(st.lanes).map(([lane, l]) => ({ lane, steps: { ...st.steps, ...(l?.steps || {}) }, own: l?.steps || {} })) : [{ lane: null, steps: st.steps || {}, own: null }]));
  const gidOf = (st, lane) => 'g/' + st.name + '/' + (lane || '-');
  const title = (st, lane) => [many || lane ? st.name : '', lane].filter(Boolean).join(' · ');
  let previous = node('trigger', 'push · pull request · tag', { kind: 'trigger', group: 'trigger', detail: { what: 'What starts the pipeline: a pull request, a version tag, a manual run.' } });
  groups.push({ id: 'trigger', label: '' });
  // the checks of every track
  model.stages.forEach((st, si) => {
    previous = legs[si].flatMap(({ lane, steps, own }) => {
      const gid = gidOf(st, lane);
      groups.push({ id: gid, label: title(st, lane) || 'checks', at: { stage: si, lane } });
      return chain(sorted(steps).filter(([id]) => stageOf(id) === 'verify').map(([id, s]) => stepNode(gid + '/', id, s, gid, { stage: si, lane, own: own && own[id] ? 'lane' : 'stage' })), previous);
    });
    previous = [...new Set(previous)];
  });
  const checked = previous;
  // the security job: after every check, before the first delivery
  const security = sorted(model.stages[0].steps).filter(([id]) => stageOf(id) === 'security');
  if (security.length) {
    groups.push({ id: 'security', label: 'security', at: { stage: 0, lane: null, area: 'security' } });
    const last = chain(security.map(([id, s]) => stepNode('security/', id, s, 'security', { stage: 0, lane: null, own: 'stage' })), previous);
    if (security.some(([, s]) => active(s))) previous = [].concat(last);
  }
  // on a tag, the deliveries
  model.stages.forEach((st, si) => {
    previous = legs[si].map(({ lane, steps, own }) => {
      const gid = gidOf(st, lane), box = 'd/' + st.name + '/' + (lane || '-');
      groups.push({ id: box, label: ['delivery', title(st, lane)].filter(Boolean).join(' · ') });
      const at = { stage: si, lane, own: own && own.deliver ? 'lane' : 'stage' };
      const n = steps.deliver ? stepNode(gid + '/', 'deliver', sorted({ deliver: steps.deliver })[0][1], box, at)
        : node(gid + '/deliver', 'deliver', { group: box, kind: 'skip', stage: 'deliver', sub: 'default', at: { ...at, own: 'stage', step: 'deliver' }, detail: { step: 'deliver', what: meta.deliver?.label || '', how: 'the default publication of the kind' } });
      wire(previous, n);
      return n;
    });
  });
  const docs = model.stages[0].steps?.docs;
  if (docs) { groups.push({ id: 'docs', label: 'documentation', at: { stage: 0, lane: null, area: 'docs' } }); const n = stepNode('docs/', 'docs', docs, 'docs', { stage: 0, lane: null, own: 'stage' }); wire(previous, n); previous = [n]; }
  // the training of a model: after the checks, by hand, beside the release
  const train = model.stages[0].steps?.train;
  if (train) { groups.push({ id: 'train', label: 'model, by hand', at: { stage: 0, lane: null, area: 'train' } }); wire(checked, stepNode('train/', 'train', train, 'train', { stage: 0, lane: null, own: 'stage' })); }
  const end = node('end', 'released', { kind: 'end', group: 'end', detail: { what: 'The version is published.' } });
  groups.push({ id: 'end', label: '' });
  wire(previous, end);
  return { nodes, edges, groups };
}

async function view(repo, corral, model, extra = {}) {
  const r = await corral.ci(repo);
  // rows: one job per row (a Corral that does not know it draws one long line)
  const base = { kind: 'graph', layout: 'rows', title: repo + ' · ci/ci.yml', repo, file: r.file, nodes: [], edges: [], groups: [], notes: [], editor: { plugin: 'ci-graph', preview: 'preview', apply: 'apply', state: 'layout' }, steps: r.steps, libs: r.libs || [], pos: (await corral.storage.get('pos:' + repo)) || {} };
  if (!r.file && !model) return { view: { ...base, notes: ['No ci/ci.yml in ' + repo + ': `corral ci init --repo ' + repo + '` writes one.'] } };
  if (!r.contract && !model) return { view: { ...base, problems: r.problems.map(String), legacyVersion: r.legacy || null, notes: [r.legacy ? 'ci/ci.yml is in version ' + r.legacy + ': upgrade it to version 3 to draw and edit it.' : r.problems.some(p => /unknown step/.test(p)) ? 'This version of Corral does not know a step of ci/ci.yml: update Corral to draw it.' : 'ci/ci.yml has problems: fix them in the file first.'] } };
  const m = model || modelOf(r.contract);
  const problems = (extra.problems || (model ? [] : r.problems) || []).map(String);
  const g = build(m, r.steps, problems);
  const notes = [];
  if (m.top.runtimes) notes.push('runtimes: ' + m.top.runtimes.join(', '));
  if (m.top.environments) notes.push('environments: ' + Object.entries(m.top.environments).map(([k, v]) => k + ' → ' + v).join(', '));
  return { view: { ...base, ...g, model: m, version: r.contract?.version, legacy: !!(r.contract && r.contract.version !== 3), notes, ...extra, problems } };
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
  build, modelOf, problemsOf,
};
