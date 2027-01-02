'use strict';
/**
 * Repository × environment × key: what each repository needs (its ENVIRONMENT.md, and the keys its workflows read),
 * beside what the vault holds. A red cell is a key a deployment to staging or prod would miss; a dev one is amber.
 * Names only: no value of the vault reaches the plugin.
 */
const path = require('path');
// the environments of the vault: those of Corral (CORRAL_ENVIRONMENTS), read before each command
const DEFAULT = ['dev', 'staging', 'prod'];
let ENVS = DEFAULT;

/** The key table of an ENVIRONMENT.md: [{ key, envs, secret }]. */
function parseEnvironmentDoc(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\|\s*`([A-Za-z_][A-Za-z0-9_]*)`\s*\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|/.exec(line);
    if (!m) continue;
    const envs = ENVS.filter((e) => new RegExp('\\b' + e + '\\b').test(m[3]));
    out.push({ key: m[1], envs: envs.length ? envs : ENVS, secret: /secret/i.test(m[4]) });
  }
  return out;
}

/**
 * The lines of one repository: { key, secret, cells: { env: 'set' | 'pending' | 'none' | 'missing' | null } }.
 * doc: parseEnvironmentDoc; targets: { env: vault.targets() }; pending: { env: Set of keys to fill }; none: { env: Set of keys
 * left undefined on purpose }, which nobody waits for.
 */
function matrixOf({ doc, targets, pending, none = {} }) {
  const need = new Map();
  for (const d of doc) need.set(d.key, { key: d.key, secret: d.secret, envs: new Set(d.envs) });
  for (const env of ENVS) for (const m of targets[env]?.missing || []) {
    const n = need.get(m.key) || { key: m.key, secret: m.kind === 'secret', envs: new Set() };
    // a key the workflows read is needed where they deliver: every environment but dev
    if (env !== 'dev') n.envs.add(env);
    need.set(m.key, n);
  }
  return [...need.values()].sort((a, b) => a.key.localeCompare(b.key)).map((n) => ({
    key: n.key, secret: n.secret,
    cells: Object.fromEntries(ENVS.map((env) => {
      if (!n.envs.has(env)) return [env, null];
      const have = (targets[env]?.entries || []).some((e) => e.key === n.key);
      return [env, have ? 'set' : none[env]?.has(n.key) ? 'none' : pending[env]?.has(n.key) ? 'pending' : 'missing'];
    })),
  }));
}

const CELL = { set: ['set', 'ok'], pending: ['to fill', 'bad'], none: ['undefined', ''], missing: ['missing', 'bad'] };
const cell = (state, env) => (state ? { text: CELL[state][0], tone: !['set', 'none'].includes(state) && env === 'dev' ? 'warn' : CELL[state][1] } : { text: '' });

async function rowsOf(corral, fleet) {
  const inventory = await corral.vault.inventory().catch(() => []);
  const out = [];
  for (const r of fleet) {
    const doc = parseEnvironmentDoc(await corral.readFile(path.join(r.dir, 'ENVIRONMENT.md')).catch(() => ''));
    const targets = {};
    for (const env of ENVS) targets[env] = await corral.vault.targets(r.name, env).catch(() => ({ entries: [], missing: [] }));
    const marked = (list) => Object.fromEntries(ENVS.map((env) => [env, new Set(inventory.filter((s) => s.scope === r.name || s.scope === 'shared').flatMap((s) => s.keys.filter((k) => (k[list] || []).includes(env)).map((k) => k.key)))]));
    const pending = marked('pending'), none = marked('none');
    for (const line of matrixOf({ doc, targets, pending, none })) out.push({ repo: r.name, ...line });
  }
  return out;
}

module.exports = {
  parseEnvironmentDoc, matrixOf,

  /** The grid. */
  async open({ repo } = {}, corral) {
    const fleet = (await corral.fleet()).filter((r) => r.cloned && r.enabled !== false && (!repo || r.name === repo));
    const lines = await rowsOf(corral, fleet);
    const breaks = (l, env) => l.cells[env] && !['set', 'none'].includes(l.cells[env]);
    const rows = lines.map((l) => {
      const bad = ENVS.filter((e) => e !== 'dev').filter((e) => breaks(l, e));
      const holes = ENVS.filter((e) => breaks(l, e));
      return {
        id: `${l.repo}|${l.key}`,
        tone: bad.length ? 'bad' : holes.length ? 'warn' : 'ok',
        facets: { state: [...bad.map((e) => `breaks-${e}`), ...(holes.includes('dev') ? ['dev'] : []), ...(!holes.length ? ['ok'] : [])], repo: l.repo },
        actions: holes.length ? [{
          label: 'Fill', icon: 'edit', command: 'fill', confirm: `${l.key} · ${l.repo}`,
          fields: holes.map((env) => ({ id: env, label: env, type: l.secret ? 'password' : 'text', placeholder: 'empty: added as "to fill"' })),
          args: { secret: l.secret ? 'true' : '' },
        }] : [],
        cells: { key: l.key, repo: l.repo, ...Object.fromEntries(ENVS.map((e) => [e, cell(l.cells[e], e)])) },
      };
    });
    const count = (e) => lines.filter((l) => breaks(l, e)).length;
    return {
      view: {
        kind: 'table', title: 'Environments', icon: 'lock', select: true,
        notes: [`${fleet.length} repositories, ${lines.length} keys`, ENVS.filter((e) => e !== 'dev').map((e) => `${e}: ${count(e)} would fail`).join(', ')],
        filters: [
          { id: 'state', label: 'State', options: [...ENVS.filter((e) => e !== 'dev').reverse().map((e) => ({ value: `breaks-${e}`, label: `Breaks ${e}` })), { value: 'dev', label: 'Missing in dev' }, { value: 'ok', label: 'Complete' }] },
          { id: 'repo', label: 'Repository', options: fleet.map((r) => ({ value: r.name, label: r.name })) },
        ],
        columns: [{ id: 'key', label: 'Key', mono: true }, { id: 'repo', label: 'Repository' }, ...ENVS.map((e) => ({ id: e, label: e, env: true }))],
        rows,
        empty: 'No repository describes its keys yet (ENVIRONMENT.md, ci/ci.yml).',
        actions: [
          { label: 'Declare the selection as to fill', icon: 'plus', command: 'declare', selection: true, title: 'The missing environments of the selected lines, added to the vault as keys to fill (no value)' },
          { label: 'Read again', icon: 'refresh', command: 'open', args: repo ? { repo } : {} },
        ],
        foot: 'What each repository needs comes from its ENVIRONMENT.md and the keys its workflows read; what it has, from the vault (shared, then the repository). A red cell would make a deployment fail.',
      },
    };
  },

  /** The values of one line, typed in its form: written where the vault has none; an empty one waits as to fill. */
  async fill(args, corral) {
    const [repo, key] = String(args.ids || '').split(',')[0].split('|');
    if (!repo || !key) throw new Error('A line of the grid.');
    const entries = ENVS.filter((env) => env in args).map((env) => ({ scope: repo, key, env, value: String(args[env] || '').trim(), secret: args.secret === 'true' }));
    const r = await corral.vault.fill(entries);
    await corral.out(`${key} · ${repo}: ${r.set.length} value(s) written, ${r.pending.length} to fill`, 'ok');
    return module.exports.open({}, corral);
  },

  /** The holes of the selected lines, as keys to fill. */
  async declare({ ids }, corral) {
    const wanted = new Set(String(ids || '').split(',').filter(Boolean));
    const fleet = (await corral.fleet()).filter((r) => r.cloned && [...wanted].some((id) => id.startsWith(r.name + '|')));
    const lines = (await rowsOf(corral, fleet)).filter((l) => wanted.has(`${l.repo}|${l.key}`));
    const entries = lines.map((l) => ({ scope: l.repo, key: l.key, envs: ENVS.filter((e) => l.cells[e] === 'missing'), secret: l.secret })).filter((e) => e.envs.length);
    const r = entries.length ? await corral.vault.declare(entries) : { added: [] };
    await corral.out(r.added.length ? `${r.added.length} key(s) to fill added to the vault` : 'Nothing to declare: the selected lines are already in the vault (filled or to fill)', r.added.length ? 'ok' : 'dim');
    return module.exports.open({}, corral);
  },
};

// each command starts from the environments of this vault
for (const [name, run] of Object.entries(module.exports)) {
  if (run?.constructor?.name === 'AsyncFunction') module.exports[name] = async (args, corral) => { ENVS = (await corral.vault.environments?.())?.map((e) => e.id) || DEFAULT; return run(args, corral); };
}
