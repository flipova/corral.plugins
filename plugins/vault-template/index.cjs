'use strict';
/**
 * A template of the vault: every key each repository needs, per environment, without any value, kept in the starter
 * folder (corral.vault-template.json, versioned with it). Three commands:
 *
 *   scan   reads the fleet (ENVIRONMENT.md and ci/ci.yml of each cloned repository) and adds what is missing to the
 *          template, with where to find each key; it never removes a line
 *   open   the template beside the vault: what is filled, what is waiting, what is not in the vault yet
 *   sync   declares in the vault every key of the template that is not there yet, as "to fill" (no value): what has a
 *          value is never touched, and you only type the values in the Vault screen
 *
 * Keys used by several repositories for the same thing (Cloudflare, the tokens of the organization, DeepL) belong to
 * `shared`; every other key to its repository.
 */
const path = require('path');
const SOURCES = require('./sources.json').keys;

const FILE = 'corral.vault-template.json';
// the environments of the vault: those of Corral (CORRAL_ENVIRONMENTS), read before each command
const DEFAULT = ['dev', 'staging', 'prod'];
let ENVS = DEFAULT;
const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** shared by nature: one value for the whole organization */
const SHARED = new Set(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'ORG_READ_TOKEN', 'CORRAL_PACKAGES_TOKEN', 'DEEPL_API_KEY', 'LLM_API_KEY']);
/** settings of the pipeline, not values to keep in the vault */
const IGNORED = new Set(['CORRAL_KEEP_VERSIONS', 'GITHUB_TOKEN', 'CORRAL_APPLY_FIXES']);

const empty = () => ({ $plugin: 'vault-template', $comment: 'The keys each repository needs, per environment, without any value (vault-template plugin). Fill the values in the Vault screen of Corral.', shared: {}, repos: {} });

/** Where to find a key: the note and the link of sources.json (exact name, then prefix rules like *_SUPABASE_URL). */
function sourceOf(key) {
  if (SOURCES[key]) return SOURCES[key];
  const rule = Object.keys(SOURCES).find((k) => k.startsWith('*') && key.endsWith(k.slice(1)));
  return rule ? SOURCES[rule] : null;
}

/** The rows of the key table of an ENVIRONMENT.md: [{ key, shared, envs, secret }]. */
function parseEnvironmentDoc(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\|\s*`([A-Za-z_][A-Za-z0-9_]*)`\s*\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|/.exec(line);
    if (!m) continue;
    const envs = ENVS.filter((e) => new RegExp('\\b' + e + '\\b').test(m[3]));
    out.push({ key: m[1], shared: /shared/i.test(m[2]), envs: envs.length ? envs : ENVS, secret: /secret/i.test(m[4]) });
  }
  return out;
}

/** The vars.X and secrets.X a CI contract reads: [{ key, secret }]. */
function parseCi(text) {
  const out = new Map();
  for (const m of String(text || '').matchAll(/\$\{\{[^}]*?\b(vars|secrets)\.([A-Za-z_][A-Za-z0-9_]*)/g)) if (!IGNORED.has(m[2])) out.set(m[2], { key: m[2], secret: m[1] === 'secrets' || (out.get(m[2])?.secret ?? false) });
  return [...out.values()];
}

/** The exceptions of the template (keep): keys set on the forge itself, a name or NAME_*. */
const excepted = (template, key) => Object.keys(template.keep || {}).some((rule) => new RegExp(`^${rule.split('*').map((x) => x.replace(/[^\w]/g, '\\$&')).join('.*')}$`).test(key));
const PLACE = { repository: 'one value on the forge', environment: 'one per environment on the forge', both: 'one for the checks, one per environment', organization: 'the organization', vault: 'never on the forge' };

/** Adds what is found to the template (never removes, never changes a line someone wrote). Returns the count added. */
function merge(template, found) {
  let added = 0;
  for (const f of found) {
    if (!KEY.test(f.key) || IGNORED.has(f.key) || excepted(template, f.key)) continue;
    const shared = f.shared || SHARED.has(f.key);
    const bucket = shared ? template.shared : (template.repos[f.repo] ||= {});
    const src = sourceOf(f.key);
    const cur = bucket[f.key];
    if (!cur) {
      bucket[f.key] = { envs: f.envs?.length ? [...f.envs] : shared ? ENVS.filter((e) => e !== 'dev') : [...ENVS], secret: !!f.secret, ...(src?.note ? { note: src.note } : {}), ...(src?.url ? { url: src.url } : {}) };
      added++;
    } else {
      const envs = new Set([...(cur.envs || []), ...(f.envs || [])]);
      const before = (cur.envs || []).length;
      cur.envs = ENVS.filter((e) => envs.has(e));
      if (cur.envs.length !== before) added++;
      if (f.secret && cur.secret === undefined) cur.secret = true;
      // a pipeline that reads a shared key receives it
      if (shared && f.ci && Array.isArray(cur.repos) && !cur.repos.includes(f.repo)) { cur.repos = [...cur.repos, f.repo].sort(); added++; }
    }
  }
  return added;
}

/** The template as a flat list: [{ scope, key, envs, secret, note, url }]. */
function entriesOf(template) {
  const list = [];
  for (const [key, e] of Object.entries(template.shared || {})) list.push({ scope: 'shared', key, ...e });
  for (const [repo, keys] of Object.entries(template.repos || {})) for (const [key, e] of Object.entries(keys || {})) list.push({ scope: repo, key, ...e });
  return list.map((x) => ({ ...x, envs: (x.envs?.length ? x.envs : ENVS).filter((e) => ENVS.includes(e)) }));
}

/** Where the starter folder is (the folder of the workspace that holds repos.txt), relative to the workspace. */
async function starterOf(corral) {
  for (const name of await corral.list('.')) {
    const has = await corral.list(name).catch(() => []);
    if (has.includes('repos.txt')) return name;
  }
  if ((await corral.list('.')).includes('repos.txt')) return '.';
  throw new Error('No starter folder (a folder with repos.txt) in the workspace.');
}

async function readTemplate(corral) {
  const dir = await starterOf(corral);
  const file = dir === '.' ? FILE : `${dir}/${FILE}`;
  const text = await corral.readFile(file).catch(() => null);
  if (!text) return { file, template: empty(), exists: false };
  const t = JSON.parse(text);
  return { file, template: { ...empty(), ...t, shared: t.shared || {}, repos: t.repos || {} }, exists: true };
}

/** The state of each line of the template in the vault: filled, to fill (declared), missing. */
function stateOf(entry, inventory) {
  const scope = inventory.find((s) => s.scope === entry.scope);
  const k = scope?.keys.find((x) => x.key === entry.key);
  const filled = entry.envs.filter((e) => k?.envs.includes(e));
  const pending = entry.envs.filter((e) => k?.pending?.includes(e));
  const missing = entry.envs.filter((e) => !filled.includes(e) && !pending.includes(e));
  return { filled, pending, missing };
}

/** The entries of the vault that have a value: [{ scope, key, env }] (names only, the values stay in the vault). */
function filledOf(inventory) {
  const out = [];
  for (const s of inventory || []) for (const k of s.keys || []) for (const env of k.envs || []) out.push({ scope: s.scope, key: k.key, env });
  return out;
}
/** What a fill did, in one line. */
async function report(corral, what, r) {
  const copied = (r.copied || []).length;
  await corral.out(`${what}: ${r.set.length} value(s) written${copied ? ` (${copied} copied)` : ''}, ${r.pending.length} to fill${r.kept.length ? `, ${r.kept.length} kept` : ''}`, 'ok');
  if ((r.missing || []).length) await corral.out(`${r.missing.length} environment(s) had nothing to copy (the source has no value there): left to fill`, 'warn');
}

const ref = (x) => `${x.scope}|${x.env}|${x.key}`;
const parseRef = (v) => { const [scope, env, ...rest] = String(v || '').split('|'); const key = rest.join('|'); return scope && env && key ? { scope, env, key } : null; };
const refKey = (v) => { const [scope, ...rest] = String(v || '').split('|'); const key = rest.join('|'); return scope && key ? { scope, key } : null; };

/** The values a line can be copied from, for the picker: [{ value, label: key, path: [scope, env], hint }]; the same key first. */
function sourcesFor(e, env, filled) {
  const others = filled.filter((x) => !(x.scope === e.scope && x.key === e.key && x.env === env));
  const order = (sc) => (sc === 'shared' ? '0' : '1' + sc);
  return others.sort((a, b) => order(a.scope).localeCompare(order(b.scope)) || ENVS.indexOf(a.env) - ENVS.indexOf(b.env) || (a.key === e.key ? -1 : b.key === e.key ? 1 : a.key.localeCompare(b.key)))
    .map((x) => ({ value: ref(x), label: x.key, path: [x.scope, x.env], ...(x.key === e.key ? { hint: 'same key' } : {}) }));
}

/** The form of one environment of a line: a value copied from the vault (picker), or typed. */
function envFields(e, env, filled) {
  return [
    ...(filled.length ? [{ id: `from_${env}`, label: `${env}: copy from the vault`, type: 'picker', value: '', options: [{ value: '', label: 'Type the value below' }, ...sourcesFor(e, env, filled)] }] : []),
    { id: env, label: `${env}: value`, type: e.secret ? 'password' : 'text', placeholder: 'empty: added as "to fill", filled later (ignored when copied)' },
  ];
}

module.exports = {
  parseEnvironmentDoc, filledOf, sourcesFor, parseRef, parseCi, merge, entriesOf, sourceOf, stateOf, FILE,

  /** Reads the fleet and completes the template. */
  async scan(_args, corral) {
    const { file, template, exists } = await readTemplate(corral);
    const found = [];
    for (const r of (await corral.fleet()).filter((x) => x.cloned)) {
      const doc = await corral.readFile(path.join(r.dir, 'ENVIRONMENT.md')).catch(() => '');
      for (const row of parseEnvironmentDoc(doc)) found.push({ ...row, repo: r.name });
      const ci = await corral.readFile(path.join(r.dir, 'ci', 'ci.yml')).catch(() => '');
      for (const row of parseCi(ci)) found.push({ ...row, ci: true, repo: r.name, envs: SHARED.has(row.key) ? ENVS.filter((e) => e !== 'dev') : undefined });
    }
    const added = merge(template, found);
    if (!added && exists) {
      await corral.out(`${file}: nothing new in the fleet`, 'ok');
      return module.exports.open({}, corral);
    }
    if (await corral.writeFile(file, JSON.stringify(template, null, 2) + '\n')) await corral.out(`${file}: ${added} line(s) added`, 'ok');
    return module.exports.open({}, corral);
  },

  /** The template beside the vault. */
  async open(_args, corral) {
    const { file, template, exists } = await readTemplate(corral);
    const inventory = await corral.vault.inventory().catch(() => []);
    const list = entriesOf(template);
    const filled = filledOf(inventory);
    const rows = list.map((e) => {
      const s = stateOf(e, inventory);
      const tone = s.missing.length ? 'warn' : s.pending.length ? 'info' : 'ok';
      const cellOf = (env) => {
        if (!e.envs.includes(env)) return { text: '' };
        const action = { label: `Fill ${env}`, command: 'fill', confirm: `${e.key} · ${e.scope} · ${env}${e.note ? ` · ${e.note}` : ''}`, fields: envFields(e, env, filled) };
        if (s.filled.includes(env)) return { text: '••••••', kind: 'dots' };
        return s.pending.includes(env) ? { text: 'to fill', tone: 'warn', action } : { text: 'not in the vault', tone: 'bad', action };
      };
      const open = e.envs.filter((env) => !s.filled.includes(env));
      return {
        id: `${e.scope}|${e.key}`,
        tone,
        url: e.url || undefined,
        urlTitle: e.url ? `Where to find it: ${e.url}` : undefined,
        actions: open.length ? [{
          label: 'Fill', icon: 'edit', command: 'fill',
          confirm: `${e.key} · ${e.scope}${e.note ? ` · ${e.note}` : ''}`,
          fields: open.flatMap((env) => envFields(e, env, filled)),
        }] : [],
        facets: { state: [...(s.missing.length ? ['missing'] : []), ...(s.pending.length ? ['pending'] : []), ...(!s.missing.length && !s.pending.length ? ['filled'] : []), ...(s.filled.length && (s.missing.length || s.pending.length) ? ['partly'] : [])], scope: e.scope },
        cells: {
          key: { text: e.key, kind: 'code', sub: [PLACE[e.place], e.note].filter(Boolean).join(' · ') },
          scope: e.scope,
          kind: { text: e.secret ? 'Secret' : 'Plain', kind: 'tag' },
          ...Object.fromEntries(ENVS.map((env) => [env, cellOf(env)])),
        },
      };
    });
    const keyed = [...new Map(filled.map((x) => [`${x.scope}|${x.key}`, x])).values()].sort((a, b) => a.key.localeCompare(b.key) || a.scope.localeCompare(b.scope));
    const missing = rows.filter((r) => r.tone === 'warn').length;
    const pending = rows.filter((r) => r.tone === 'info').length;
    return {
      view: {
        kind: 'table', layout: 'vault', tabs: 'scope', allTitle: 'Every key of the template', title: 'Vault template', icon: 'lock', select: true,
        notes: [exists ? file : `${file} (not written yet: Scan the fleet)`, `${rows.length} key(s)`, `${missing} not in the vault, ${pending} to fill`],
        filters: [
          { id: 'state', label: 'State', options: [{ value: 'filled', label: 'Filled' }, { value: 'pending', label: 'To fill' }, { value: 'missing', label: 'Not in the vault' }, { value: 'partly', label: 'Partly filled' }] },
        ],
        columns: [{ id: 'key', label: 'Key' }, { id: 'scope', label: 'Scope' }, { id: 'kind', label: 'Kind' }, ...ENVS.map((e) => ({ id: e, label: e, env: true }))],
        rows,
        empty: 'The template is empty: Scan the fleet to fill it from the repositories.',
        actions: [
          { label: 'Add to the vault', icon: 'plus', command: 'sync', kind: 'primary', title: 'Every key of the template not in the vault yet, as "to fill" (no value)' },
          { label: 'Add the selection', icon: 'plus', command: 'sync', selection: true },
          ...(keyed.length ? [{ label: 'Copy into the selection', icon: 'copy', command: 'copy', selection: true, title: 'The value of one key of the vault, environment by environment, into every selected line that has none',
            confirm: 'Each selected line takes, in each of its environments, the value of the chosen key in the same environment. A value already there is kept.',
            fields: [{ id: 'source', label: 'Copy from', type: 'picker', value: '', placeholder: 'Choose a key of the vault', options: keyed.map((x) => ({ value: `${x.scope}|${x.key}`, label: x.key, path: [x.scope] })) }] }] : []),
          { label: 'Scan the fleet', icon: 'refresh', command: 'scan' },
        ],
        foot: 'Nothing here holds a value. A key added to the vault waits as "to fill" in the Vault screen, with its link; a value already there is never replaced.',
      },
    };
  },

  /** The values of one line typed in its form: written where the vault has none; an empty one waits as "to fill". */
  async fill(args, corral) {
    const { template } = await readTemplate(corral);
    const id = String(args.ids || '').split(',')[0];
    const e = entriesOf(template).find((x) => `${x.scope}|${x.key}` === id);
    if (!e) throw new Error(`Not in the template: ${id}`);
    // the environments of the form only (a cell fills one environment, the line fills those still open)
    const asked = e.envs.filter((env) => env in args || `from_${env}` in args);
    const entries = asked.map((env) => {
      const from = parseRef(args[`from_${env}`]);
      return { scope: e.scope, key: e.key, env, value: from ? '' : typeof args[env] === 'string' ? args[env].trim() : '', ...(from ? { from } : {}), secret: !!e.secret, note: e.note || '', url: e.url || '' };
    });
    if (!entries.length) throw new Error('Nothing to fill in this form.');
    const r = await corral.vault.fill(entries);
    // a Corral older than the copies writes no value for them: said, instead of a silent "to fill"
    if (entries.some((x) => x.from) && !Array.isArray(r.copied)) await corral.out('This version of Corral cannot copy a value inside the vault yet (update the extension): the copied environments wait as to fill.', 'warn');
    await report(corral, e.key, r);
    return module.exports.open({}, corral);
  },

  /** The value of one key of the vault, environment by environment, into the selected lines that have none. */
  async copy(args, corral) {
    const { template } = await readTemplate(corral);
    const source = refKey(args.source);
    if (!source) throw new Error('Choose the key to copy from.');
    const wanted = new Set(String(args.ids || '').split(',').filter(Boolean));
    const list = entriesOf(template).filter((e) => wanted.has(`${e.scope}|${e.key}`) && !(e.scope === source.scope && e.key === source.key));
    if (!list.length) throw new Error('Select the lines to fill first.');
    const entries = list.flatMap((e) => e.envs.map((env) => ({ scope: e.scope, key: e.key, env, value: '', from: { scope: source.scope, key: source.key, env }, secret: !!e.secret, note: e.note || '', url: e.url || '' })));
    const r = await corral.vault.fill(entries);
    if (!Array.isArray(r.copied)) await corral.out('This version of Corral cannot copy a value inside the vault yet (update the extension): the lines wait as to fill.', 'warn');
    await report(corral, `${source.key} · ${source.scope}`, r);
    return module.exports.open({}, corral);
  },

  /** Declares in the vault what the template lists and the vault lacks. */
  async sync({ ids }, corral) {
    const { template } = await readTemplate(corral);
    const wanted = new Set(String(ids || '').split(',').filter(Boolean));
    const list = entriesOf(template).filter((e) => !wanted.size || wanted.has(`${e.scope}|${e.key}`));
    const fleet = new Set((await corral.fleet()).map((r) => r.name));
    const unknown = [...new Set(list.filter((e) => e.scope !== 'shared' && !fleet.has(e.scope)).map((e) => e.scope))];
    if (unknown.length) await corral.out(`not in the fleet, skipped: ${unknown.join(', ')}`, 'warn');
    const entries = list.filter((e) => e.scope === 'shared' || fleet.has(e.scope)).map((e) => ({ scope: e.scope, key: e.key, envs: e.envs, secret: !!e.secret, note: e.note || '', url: e.url || '' }));
    const r = await corral.vault.declare(entries);
    await corral.out(r.added.length ? `${r.added.length} key(s) to fill added to the vault: fill them in the Vault screen` : 'The vault already has every key of the template', r.added.length ? 'ok' : 'dim');
    return module.exports.open({}, corral);
  },
};

// each command starts from the environments of this vault
for (const [name, run] of Object.entries(module.exports)) {
  if (run?.constructor?.name === 'AsyncFunction') module.exports[name] = async (args, corral) => { ENVS = (await corral.vault.environments?.())?.map((e) => e.id) || DEFAULT; return run(args, corral); };
}
