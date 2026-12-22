'use strict';
/**
 * The versions of a repository as a graph: one lane per channel (alpha, beta, rc, stable), each version a node in its
 * order, a wire from a version to the next one of its channel and from a prerelease to the stable version it became.
 * A click on a version shows its date, its author and the commits it brought since the version before.
 */
const SEMVER = /^(.*?)(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
function parse(tag) {
  const m = SEMVER.exec(tag); if (!m) return null;
  const pre = m[5] || '';
  const channel = /^alpha/.test(pre) ? 'alpha' : /^beta/.test(pre) ? 'beta' : /^rc/.test(pre) ? 'rc' : pre ? 'other' : 'stable';
  return { tag, prefix: m[1], v: [+m[2], +m[3], +m[4]], pre, channel, base: m[2] + '.' + m[3] + '.' + m[4] };
}
const preNum = p => { const m = /(\d+)$/.exec(p); return m ? +m[1] : 0; };
const ORDER = { alpha: 0, beta: 1, rc: 2, other: 3, stable: 4 };
function cmp(a, b) {
  for (let i = 0; i < 3; i++) if (a.v[i] !== b.v[i]) return a.v[i] - b.v[i];
  if (ORDER[a.channel] !== ORDER[b.channel]) return ORDER[a.channel] - ORDER[b.channel];
  return preNum(a.pre) - preNum(b.pre);
}

module.exports = {
  async graph({ repo, prefix }, corral) {
    const r = (await corral.fleet()).find(x => x.name === repo);
    if (!r?.cloned) throw new Error(repo + ' is not cloned.');
    const out = await corral.exec('git', ['for-each-ref', '--sort=creatordate', '--format=%(refname:short)%09%(creatordate:iso-strict)%09%(*objectname:short)%(objectname:short)%09%(taggername)%(authorname)%09%(contents:subject)', 'refs/tags'], { cwd: r.dir, timeout: 60000 });
    if (out.code !== 0) throw new Error('git: ' + out.stderr.trim());
    let tags = out.stdout.split('\n').filter(Boolean).map(l => { const [tag, date, sha, who, subject] = l.split('\t'); return { ...parse(tag), date, sha: sha.slice(0, 7), who, subject }; }).filter(t => t.v && !/^archive\//.test(t.tag));
    // one product per prefix (v, app@…): the most used one unless asked
    const prefixes = [...new Set(tags.map(t => t.prefix))];
    const use = prefix ?? prefixes.sort((a, b) => tags.filter(t => t.prefix === b).length - tags.filter(t => t.prefix === a).length)[0];
    tags = tags.filter(t => t.prefix === use).sort(cmp);
    const lanes = ['stable', 'rc', 'beta', 'alpha', 'other'].filter(c => tags.some(t => t.channel === c));
    const LABEL = { stable: 'stable', rc: 'rc', beta: 'beta', alpha: 'alpha', other: 'other' };
    const nodes = [{ id: 'start', label: use ? use + ' versions' : 'versions', kind: 'trigger', group: 'start', detail: { what: tags.length + ' versions' } }];
    const edges = [];
    const groups = [{ id: 'start', label: '' }, ...lanes.map(c => ({ id: 'ch/' + c, label: LABEL[c] }))];
    const lastOf = {};
    for (let i = 0; i < tags.length; i++) {
      const t = tags[i], prev = tags[i - 1];
      let commits = '';
      if (prev) {
        const log = await corral.exec('git', ['log', '--format=%h %s', '-n', '30', prev.tag + '..' + t.tag], { cwd: r.dir, timeout: 30000 });
        commits = log.code === 0 ? log.stdout.trim() : '';
      }
      const count = commits ? commits.split('\n').length : 0;
      const id = 't/' + t.tag;
      nodes.push({ id, label: t.tag, kind: t.channel === 'stable' ? 'step' : 'skip', stage: t.channel === 'stable' ? 'deliver' : t.channel === 'rc' ? 'security' : 'verify', group: 'ch/' + t.channel, sub: String(t.date).slice(0, 10) + (count ? ' · ' + count + (count >= 30 ? '+' : '') + ' commits' : ''), detail: { what: (t.subject || t.tag) + ' · ' + String(t.date).slice(0, 16).replace('T', ' ') + (t.who ? ' · ' + t.who : ''), how: commits || 'first version', mode: t.channel, step: t.sha } });
      edges.push([lastOf[t.channel] || (t.channel === 'stable' ? 'start' : lastOf.stable || 'start'), id]);
      // a prerelease that became this stable version
      if (t.channel === 'stable') for (const c of ['rc', 'beta', 'alpha', 'other']) { const p = [...tags.slice(0, i)].reverse().find(x => x.channel === c && x.base === t.base); if (p) { edges.push(['t/' + p.tag, id]); break; } }
      lastOf[t.channel] = id;
    }
    const notes = [tags.length + ' versions', prefixes.length > 1 ? 'prefixes: ' + prefixes.map(p => p || '(none)').join(', ') : ''].filter(Boolean);
    if (!tags.length) notes.push('No version tag yet (v1.0.0, app@1.0.0…).');
    return { view: { kind: 'graph', title: repo + ' · versions', repo, nodes, edges: [...new Map(edges.map(e => [e.join('>'), e])).values()], groups, notes, legend: { verify: 'alpha / beta', security: 'rc', deliver: 'stable' } } };
  },
};
