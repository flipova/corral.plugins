'use strict';
/**
 * Keys rolled on their provider, brought back into the vault. A table of mappings (corral.vault-rotation.json in the
 * starter folder, no value in it) says where each key of the vault comes from:
 *
 *   { "sources": { "supabase-prod": { "provider": "supabase", "project": "<ref>", "env": "prod" } },
 *     "map": [ { "source": "supabase-prod", "field": "publishable", "scope": "shared", "key": "VITE_SUPABASE_PUBLISHABLE_KEY" } ] }
 *
 * Providers: supabase (Management API: url, publishable, secret, anon, service_role, publishable:<name>, secret:<name>),
 * http (an https JSON address, the field is a path like data.key), command (a program that prints the value).
 * The token of a source stays in VS Code (secrets of the plugin). Check reads every source, compares with the vault
 * inside Corral (same, changed, absent) and offers to update what changed, after the confirmation of Corral.
 */
const FILE = 'corral.vault-rotation.json';
// the environments of the vault: those of Corral (CORRAL_ENVIRONMENTS), read before each command
const DEFAULT = ['dev', 'staging', 'prod'];
let ENVS = DEFAULT;
const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

const empty = () => ({ $plugin: 'vault-rotate', $comment: 'Where each key of the vault comes from, to bring rolled keys back (vault-rotate plugin). No value here: the tokens of the sources stay in VS Code.', sources: {}, map: [] });

async function starterOf(corral) {
  for (const name of await corral.list('.')) if ((await corral.list(name).catch(() => [])).includes('repos.txt')) return name;
  if ((await corral.list('.')).includes('repos.txt')) return '.';
  throw new Error('No starter folder (a folder with repos.txt) in the workspace.');
}
async function readTable(corral) {
  const dir = await starterOf(corral);
  const file = dir === '.' ? FILE : `${dir}/${FILE}`;
  const text = await corral.readFile(file).catch(() => null);
  const t = text ? JSON.parse(text) : empty();
  return { file, table: { ...empty(), ...t, sources: t.sources || {}, map: Array.isArray(t.map) ? t.map : [] } };
}
const writeTable = (corral, file, table) => corral.writeFile(file, JSON.stringify(table, null, 2) + '\n');

/** A dotted path in a JSON answer: data.keys.0.value */
const pick = (obj, p) => String(p || '').split('.').filter(Boolean).reduce((o, k) => (o == null ? undefined : o[k]), obj);

/** The value of one field of a Supabase answer (GET /v1/projects/{ref}/api-keys?reveal=true). */
function supabaseField(ref, keys, field) {
  if (field === 'url') return `https://${ref}.supabase.co`;
  const [kind, name] = String(field).split(':');
  const list = Array.isArray(keys) ? keys : [];
  if (kind === 'anon' || kind === 'service_role') return list.find((k) => k.name === kind)?.api_key;
  if (kind === 'publishable' || kind === 'secret') return list.find((k) => k.type === kind && (!name || k.name === name))?.api_key;
  return undefined;
}

/** Reads one source: a function field -> value, or { error }. */
async function readSource(corral, id, s) {
  const token = (await corral.secrets.get(`${id}.token`)) || '';
  if (s.provider === 'supabase') {
    if (!token) return { error: 'no access token (Configure a source)' };
    const r = await corral.fetchRaw(`https://api.supabase.com/v1/projects/${encodeURIComponent(s.project)}/api-keys?reveal=true`, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
    if (!r.ok) return { error: `Supabase answered ${r.status}${r.status === 401 ? ' (token refused)' : r.status === 403 ? ' (the token lacks api_gateway_keys_read / secret read)' : ''}` };
    const keys = JSON.parse(r.text || '[]');
    return { get: (field) => supabaseField(s.project, keys, field) };
  }
  if (s.provider === 'http') {
    const headers = { accept: 'application/json' };
    if (token) headers[s.header || 'authorization'] = s.scheme === '' ? token : `${s.scheme || 'Bearer'} ${token}`;
    const r = await corral.fetchRaw(s.url, { headers });
    if (!r.ok) return { error: `${new URL(s.url).host} answered ${r.status}` };
    const body = JSON.parse(r.text || 'null');
    return { get: (field) => { const v = pick(body, field); return v == null ? undefined : String(v); } };
  }
  if (s.provider === 'command') {
    const r = await corral.exec(s.program, Array.isArray(s.args) ? s.args.map(String) : [], { timeout: 60000, ...(token ? { input: token } : {}) });
    if (r.code) return { error: `${s.program}: exit ${r.code}` };
    const text = String(r.stdout || '').trim();
    let body = null; try { body = JSON.parse(text); } catch { /* plain text */ }
    return { get: (field) => (field && body ? (pick(body, field) == null ? undefined : String(pick(body, field))) : text || undefined) };
  }
  return { error: `unknown provider ${s.provider}` };
}

/** Every mapping with its value from its source (kept in memory only): [{ m, env, value?, error? }]. */
async function readAll(corral, table, only) {
  const sources = {};
  const out = [];
  for (const [i, m] of table.map.entries()) {
    if (only && !only.has(String(i))) continue;
    const s = table.sources[m.source];
    if (!s) { out.push({ i, m, error: `unknown source ${m.source}` }); continue; }
    sources[m.source] ||= await readSource(corral, m.source, s).catch((e) => ({ error: e.message }));
    const src = sources[m.source];
    const env = m.env || s.env || 'prod';
    if (src.error) { out.push({ i, m, env, error: src.error }); continue; }
    const value = src.get(m.field);
    out.push(value ? { i, m, env, value } : { i, m, env, error: `${m.field}: not in the answer of ${m.source}` });
  }
  return out;
}

/** Proposed mappings for a Supabase source: the keys of the vault whose name says what they hold. */
const RULES = [[/SUPABASE_URL$/, 'url'], [/PUBLISHABLE_KEY$/, 'publishable'], [/ANON_KEY$/, 'anon'], [/SERVICE_ROLE_KEY$/, 'service_role'], [/SUPABASE_SECRET_KEY$|^SB_SECRET_KEY$/, 'secret']];
function suggest(table, id, inventory) {
  const s = table.sources[id];
  if (!s || s.provider !== 'supabase') return [];
  const env = s.env || 'prod';
  const have = new Set(table.map.map((m) => `${m.scope}|${m.key}|${m.env || table.sources[m.source]?.env || 'prod'}`));
  const out = [];
  for (const sc of inventory || []) for (const k of sc.keys || []) {
    if (!(k.envs || []).includes(env) && !(k.pending || []).includes(env)) continue;
    const rule = RULES.find(([re]) => re.test(k.key));
    if (!rule || have.has(`${sc.scope}|${k.key}|${env}`)) continue;
    out.push({ source: id, field: rule[1], scope: sc.scope, key: k.key, env });
  }
  return out;
}

const LABEL = { same: 'up to date', different: 'rolled: the vault has the old value', absent: 'not in the vault yet', error: 'source not read' };
const TONE = { same: 'ok', different: 'warn', absent: 'warn', error: 'bad' };

module.exports = {
  supabaseField, suggest, pick, FILE,

  /** Every mapping: its source read, compared with the vault. */
  async check(_args, corral) {
    const { file, table } = await readTable(corral);
    const read = await readAll(corral, table);
    const ok = read.filter((x) => x.value);
    const states = ok.length ? await corral.vault.compare(ok.map((x) => ({ scope: x.m.scope, key: x.m.key, env: x.env, value: x.value }))) : [];
    ok.forEach((x, k) => { x.state = states[k]?.state || 'error'; });
    for (const x of read) { delete x.value; if (!x.state) x.state = 'error'; }
    await corral.storage.set('lastCheck', new Date().toISOString());
    const rows = read.map((x) => ({
      id: String(x.i),
      tone: TONE[x.state],
      facets: { state: x.state, source: x.m.source },
      actions: [
        ...(['different', 'absent'].includes(x.state) ? [{ label: 'Update the vault', icon: 'refresh', command: 'update' }] : []),
        { label: 'Remove the mapping', icon: 'trash', command: 'unmap', danger: true, confirm: `${x.m.key} · ${x.m.scope} · ${x.env}: no longer followed (the vault is not changed)` },
      ],
      cells: { key: x.m.key, scope: x.m.scope, env: x.env || '·', source: `${x.m.source} · ${x.m.field}`, state: x.error ? `${LABEL.error}: ${x.error}` : LABEL[x.state] },
    }));
    const changed = read.filter((x) => ['different', 'absent'].includes(x.state)).length;
    const ids = Object.keys(table.sources);
    return {
      view: {
        kind: 'table', title: 'Rolled keys', icon: 'refresh', select: true,
        notes: [file, `${ids.length} source(s), ${table.map.length} mapping(s)`, `${changed} to update`],
        filters: [
          { id: 'state', label: 'State', options: Object.keys(LABEL).map((k) => ({ value: k, label: LABEL[k] })) },
          { id: 'source', label: 'Source', options: ids.map((x) => ({ value: x, label: x })) },
        ],
        columns: [{ id: 'key', label: 'Key', mono: true }, { id: 'scope', label: 'Scope' }, { id: 'env', label: 'Env' }, { id: 'source', label: 'From' }, { id: 'state', label: 'State', state: true }],
        rows,
        empty: 'No mapping yet: add a source (Supabase, an https JSON address or a command), then Suggest mappings.',
        actions: [
          ...(changed ? [{ label: `Update the vault (${changed})`, icon: 'refresh', command: 'update', kind: 'primary', title: 'Every key rolled on its source, written into the vault after the confirmation of Corral' }] : []),
          { label: 'Update the selection', icon: 'refresh', command: 'update', selection: true },
          { label: 'Add a source', icon: 'plus', command: 'source',
            fields: [
              { id: 'id', label: 'Name (supabase-prod)', required: true, pattern: '^[a-z0-9][a-z0-9-]{0,39}$' },
              { id: 'provider', label: 'Provider', type: 'select', value: 'supabase', options: [{ value: 'supabase', label: 'Supabase (Management API)' }, { value: 'http', label: 'An https JSON address' }, { value: 'command', label: 'A command that prints the value' }] },
              { id: 'target', label: 'Supabase project ref, https address, or program and its arguments' },
              { id: 'env', label: 'Environment of its keys', type: 'select', value: 'prod', options: ENVS },
              { id: 'token', label: 'Access token (kept by VS Code; Supabase: a personal access token)', type: 'password' },
            ] },
          ...(ids.length ? [{ label: 'Suggest mappings', icon: 'wand', command: 'suggest', fields: [{ id: 'source', label: 'Source', type: 'select', value: ids[0], options: ids }] }] : []),
          { label: 'Add a mapping', icon: 'plus', command: 'map', fields: [
            { id: 'source', label: 'Source', type: 'select', value: ids[0] || '', options: ids.length ? ids : [''] },
            { id: 'field', label: 'Field (supabase: url, publishable, secret, anon, service_role; http: a path like data.key)', required: true },
            { id: 'scope', label: 'Scope in the vault (shared or a repository)', value: 'shared', required: true },
            { id: 'key', label: 'Key', required: true, pattern: '^[A-Za-z_][A-Za-z0-9_]*$' },
            { id: 'env', label: 'Environment (empty: the one of the source)', type: 'select', value: '', options: ['', ...ENVS] },
          ] },
          { label: 'Check again', icon: 'refresh', command: 'check' },
        ],
        foot: 'The values are read from the sources when you check or update, and compared with the vault inside Corral; none is shown or written in the table file. Publish the updated keys to the forge afterwards (Vault screen, or the Vault and GitHub plugin).',
      },
    };
  },

  /** Writes into the vault the keys that changed on their source (all, or the lines given). */
  async update({ ids } = {}, corral) {
    const { table } = await readTable(corral);
    const only = ids ? new Set(String(ids).split(',').filter(Boolean)) : null;
    const read = (await readAll(corral, table, only)).filter((x) => x.value);
    if (!read.length) throw new Error('Nothing could be read from the sources.');
    const r = await corral.vault.update(read.map((x) => ({ scope: x.m.scope, key: x.m.key, env: x.env, value: x.value })));
    await corral.out(r.updated.length ? `${r.updated.length} value(s) updated in the vault: ${r.updated.map((u) => `${u.key} · ${u.scope} · ${u.env}`).join(', ')}. Publish them to the forge.` : 'The vault was already up to date', r.updated.length ? 'ok' : 'dim');
    return module.exports.check({}, corral);
  },

  /** Adds or replaces a source (its token in the secrets of the plugin). */
  async source({ id, provider, target, env, token }, corral) {
    if (!ID.test(String(id || ''))) throw new Error('Name: lowercase letters, digits and dashes.');
    if (!ENVS.includes(env)) throw new Error(`Environment: ${ENVS.join(', ')}.`);
    const t = String(target || '').trim();
    let s;
    if (provider === 'supabase') { if (!/^[a-z0-9]{20}$/.test(t)) throw new Error('The project ref of Supabase: 20 lowercase letters and digits (Project Settings, General).'); s = { provider, project: t, env }; }
    else if (provider === 'http') { if (!/^https:\/\//.test(t)) throw new Error('An https address.'); s = { provider, url: t, env }; }
    else if (provider === 'command') { const [program, ...args] = t.split(/\s+/).filter(Boolean); if (!program) throw new Error('The program and its arguments.'); s = { provider, program, args, env }; }
    else throw new Error('Provider: supabase, http or command.');
    const { file, table } = await readTable(corral);
    table.sources[id] = s;
    await writeTable(corral, file, table);
    if (token && String(token).trim()) await corral.secrets.set(`${id}.token`, String(token).trim());
    await corral.out(`${id}: source saved${token ? ', token kept by VS Code' : ''}`, 'ok');
    return provider === 'supabase' ? module.exports.suggest({ source: id }, corral) : module.exports.check({}, corral);
  },

  /** The mappings the names of the vault suggest for a Supabase source, added to the table. */
  async suggest({ source }, corral) {
    const { file, table } = await readTable(corral);
    const add = suggest(table, source, await corral.vault.inventory().catch(() => []));
    if (add.length) { table.map.push(...add); await writeTable(corral, file, table); }
    await corral.out(add.length ? `${add.length} mapping(s) added: ${add.map((m) => `${m.key} (${m.scope}) ← ${m.field}`).join(', ')}` : `No key of the vault matches the fields of ${source}: add the mappings by hand`, add.length ? 'ok' : 'dim');
    return module.exports.check({}, corral);
  },

  /** One mapping typed in a form. */
  async map({ source, field, scope, key, env }, corral) {
    const { file, table } = await readTable(corral);
    if (!table.sources[source]) throw new Error('Add the source first.');
    if (!KEY.test(String(key || ''))) throw new Error('Key: letters, digits and _.');
    if (env && !ENVS.includes(env)) throw new Error(`Environment: ${ENVS.join(', ')}.`);
    table.map.push({ source, field: String(field).trim(), scope: String(scope || 'shared').trim(), key, ...(env ? { env } : {}) });
    await writeTable(corral, file, table);
    return module.exports.check({}, corral);
  },

  /** Stops following the selected mappings (the vault is not changed). */
  async unmap({ ids }, corral) {
    const { file, table } = await readTable(corral);
    const drop = new Set(String(ids || '').split(',').filter(Boolean).map(Number));
    table.map = table.map.filter((_, i) => !drop.has(i));
    await writeTable(corral, file, table);
    return module.exports.check({}, corral);
  },
};

// each command starts from the environments of this vault
for (const [name, run] of Object.entries(module.exports)) {
  if (run?.constructor?.name === 'AsyncFunction') module.exports[name] = async (args, corral) => { ENVS = (await corral.vault.environments?.())?.map((e) => e.id) || DEFAULT; return run(args, corral); };
}
