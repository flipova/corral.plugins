'use strict';
/**
 * Pipeline graph: turns the contract ci/ci.yml (read and checked by Corral, `corral.ci(repo)`) into nodes and wires.
 * The order follows the generated pipeline: tracks run one after the other; inside a track, the parallel lanes run
 * side by side; the security job runs next to the checks of the first track and the delivery waits for both; the
 * documentation site is built after the delivery of the first track.
 */
const how = s => (!s ? '' : s.skip !== undefined ? 'skip: ' + s.skip : s.run !== undefined ? s.run : s.script !== undefined ? s.script + (s.args ? ' ' + s.args : '') : s.use !== undefined ? 'use: ' + s.use : '');
const mode = s => (!s ? '' : s.skip !== undefined ? 'skip' : s.run !== undefined ? 'run' : s.script !== undefined ? 'script' : s.use !== undefined ? 'use' : '');

function build(contract, catalog) {
  const meta = Object.fromEntries(catalog.map(x => [x.id, x]));
  const order = id => { const i = catalog.findIndex(x => x.id === id); return i < 0 ? 999 : i; };
  const nodes = [], edges = [], groups = [];
  const node = (id, label, extra) => { nodes.push({ id, label, ...extra }); return id; };
  const wire = (a, b) => { for (const x of [].concat(a)) for (const y of [].concat(b)) if (x && y) edges.push([x, y]); };
  const stages = contract.stages?.length ? contract.stages
    : [{ name: 'main', steps: contract.steps || {}, ...(contract.tracks && Object.keys(contract.tracks).length ? { lanes: contract.tracks } : {}) }];
  const sorted = steps => Object.entries(steps || {}).sort((a, b) => order(a[0]) - order(b[0]));
  const stepNode = (prefix, id, s, group, laneName) => node(prefix + id, id, { group, kind: s.skip !== undefined ? 'skip' : 'step', stage: meta[id]?.stage || 'verify', sub: mode(s), detail: { step: id, how: how(s), mode: mode(s), what: meta[id]?.label || '', blocking: meta[id]?.blocking ?? true, lane: laneName, fix: s.fix || '' } });
  let previous = node('trigger', 'push · pull request · tag', { kind: 'trigger', group: 'trigger', detail: { what: 'What starts the pipeline: a push, a pull request, a version tag.' } });
  groups.push({ id: 'trigger', label: '' });
  stages.forEach((st, si) => {
    const lanes = st.lanes && Object.keys(st.lanes).length ? Object.entries(st.lanes).map(([n, l]) => [n, { ...st.steps, ...l.steps }]) : [[null, st.steps]];
    const ends = [];
    let security = null;
    if (si === 0) {
      const sec = sorted(st.steps).filter(([id]) => meta[id]?.stage === 'security');
      if (sec.length) {
        groups.push({ id: 'security', label: 'security' });
        let last = previous;
        let first = true;
        for (const [id, s] of sec) { const n = stepNode('security/', id, s, 'security', null); first ? wire(previous, n) : wire(last, n); last = n; first = false; }
        security = last;
      }
    }
    for (const [lane, steps] of lanes) {
      const g = st.name + (lane ? ' · ' + lane : '');
      const gid = 'g/' + st.name + '/' + (lane || '-');
      groups.push({ id: gid, label: stages.length > 1 || lane ? g : 'checks' });
      let last = previous;
      for (const [id, s] of sorted(steps).filter(([id]) => (meta[id]?.stage || 'verify') === 'verify')) { const n = stepNode(gid + '/', id, s, gid, lane); wire(last, n); last = n; }
      const d = steps.deliver;
      const deliver = d ? stepNode(gid + '/', 'deliver', d, gid, lane) : node(gid + '/deliver', 'deliver', { group: gid, kind: 'skip', stage: 'deliver', sub: 'default', detail: { step: 'deliver', what: meta.deliver?.label || '', how: 'the model default publication' } });
      wire(last, deliver);
      if (security) wire(security, deliver);
      ends.push(deliver);
    }
    if (si === 0 && st.steps?.docs) { groups.push({ id: 'docs', label: 'documentation' }); const n = stepNode('docs/', 'docs', st.steps.docs, 'docs', null); wire(ends, n); }
    previous = ends;
  });
  const end = node('end', 'released', { kind: 'end', group: 'end', detail: { what: 'The version is published.' } });
  groups.push({ id: 'end', label: '' });
  wire(previous, end);
  return { nodes, edges, groups };
}

module.exports = {
  async graph(args, corral) {
    const repo = String(args.repo || '').trim();
    if (!repo) throw new Error('repo is required');
    const r = await corral.ci(repo);
    const base = { kind: 'graph', title: repo + ' · ci/ci.yml', repo, file: r.file, nodes: [], edges: [], groups: [], notes: [] };
    if (!r.file) return { view: { ...base, notes: ['No ci/ci.yml in ' + repo + ': `corral ci init --repo ' + repo + '` writes one.'] } };
    if (!r.contract) return { view: { ...base, notes: r.problems.map(String) } };
    const g = build(r.contract, r.steps);
    const extra = [];
    if (r.contract.runtimes) extra.push('runtimes: ' + r.contract.runtimes.join(', '));
    if (r.contract.environments) extra.push('environments: ' + Object.entries(r.contract.environments).map(([k, v]) => k + ' → ' + v).join(', '));
    await corral.out(repo + ': ' + g.nodes.length + ' nodes, ' + g.edges.length + ' wires', 'ok');
    return { view: { ...base, ...g, version: r.contract.version, kind2: r.contract.kind || '', notes: extra } };
  },
  build,
};
