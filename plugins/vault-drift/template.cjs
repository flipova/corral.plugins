'use strict';
/**
 * The template of the vault (corral.vault-template.json, in the starter folder): reading it, completing it from the
 * repositories, and telling what it expects of the vault. No value is ever read here: names and states only.
 */
const path = require('path');
const SOURCES = require('./sources.json').keys;

const FILE = 'corral.vault-template.json';
const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** shared by nature: one value for the whole organization */
const SHARED = new Set(['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'ORG_READ_TOKEN', 'CORRAL_PACKAGES_TOKEN', 'DEEPL_API_KEY', 'LLM_API_KEY']);
/** settings of the pipeline, not values to keep in the vault */
const IGNORED = new Set(['CORRAL_KEEP_VERSIONS', 'GITHUB_TOKEN', 'CORRAL_APPLY_FIXES']);

const empty = () => ({ $plugin: 'vault-drift', $comment: 'The keys each repository needs, per environment, and where each one goes, without any value. Fill the values in Corral.', shared: {}, repos: {} });

/** Where to find a key: the note and the link of sources.json (exact name, then prefix rules like *_SUPABASE_URL). */
function sourceOf(key) {
  if (SOURCES[key]) return SOURCES[key];
  const rule = Object.keys(SOURCES).find((k) => k.startsWith('*') && key.endsWith(k.slice(1)));
  return rule ? SOURCES[rule] : null;
}

/** The rows of the key table of an ENVIRONMENT.md: [{ key, shared, envs, secret }]. */
function parseEnvironmentDoc(text, envIds) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\|\s*`([A-Za-z_][A-Za-z0-9_]*)`\s*\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|/.exec(line);
    if (!m) continue;
    const envs = envIds.filter((e) => new RegExp('\\b' + e + '\\b').test(m[3]));
    out.push({ key: m[1], shared: /shared/i.test(m[2]), envs: envs.length ? envs : envIds, secret: /secret/i.test(m[4]) });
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

/** Adds what is found to the template (never removes, never changes a line someone wrote). Returns the names added. */
function merge(template, found, envIds) {
  const added = new Set();
  for (const f of found) {
    if (!KEY.test(f.key) || IGNORED.has(f.key) || excepted(template, f.key)) continue;
    const shared = f.shared || SHARED.has(f.key);
    const bucket = shared ? template.shared : (template.repos[f.repo] ||= {});
    const name = `${shared ? 'shared' : f.repo} · ${f.key}`, src = sourceOf(f.key), cur = bucket[f.key];
    if (!cur) {
      bucket[f.key] = { envs: f.envs?.length ? [...f.envs] : shared ? envIds.filter((e) => e !== 'dev') : [...envIds], secret: !!f.secret, ...(src?.note ? { note: src.note } : {}), ...(src?.url ? { url: src.url } : {}) };
      added.add(name);
      continue;
    }
    const envs = new Set([...(cur.envs || []), ...(f.envs || [])]), before = (cur.envs || []).length;
    cur.envs = envIds.filter((e) => envs.has(e));
    if (cur.envs.length !== before) added.add(name);
    if (f.secret && cur.secret === undefined) cur.secret = true;
    // a pipeline that reads a shared key receives it
    if (shared && f.ci && Array.isArray(cur.repos) && !cur.repos.includes(f.repo)) { cur.repos = [...cur.repos, f.repo].sort(); added.add(name); }
  }
  return [...added];
}

/** Where the starter folder is (the folder of the workspace that holds repos.txt), relative to the workspace. */
async function starterOf(corral) {
  const top = await corral.list('.');
  if (top.includes('repos.txt')) return '.';
  for (const name of top) if ((await corral.list(name).catch(() => [])).includes('repos.txt')) return name;
  throw new Error('No starter folder (a folder with repos.txt) in the workspace.');
}

async function readTemplate(corral) {
  const dir = await starterOf(corral);
  const file = dir === '.' ? FILE : `${dir}/${FILE}`;
  const text = await corral.readFile(file).catch(() => null);
  if (!text) return { file, template: empty(), exists: false };
  let t; try { t = JSON.parse(text); } catch (e) { throw new Error(`${FILE}: ${e.message}`); }
  return { file, template: { ...empty(), ...t, shared: t.shared || {}, repos: t.repos || {} }, exists: true };
}
const writeTemplate = (corral, file, template) => corral.writeFile(file, JSON.stringify(template, null, 2) + '\n');

/** What the ENVIRONMENT.md and the CI contract of the repositories ask for. */
async function readNeeds(corral, repos, envIds) {
  const found = [];
  for (const r of repos) {
    for (const row of parseEnvironmentDoc(await corral.readFile(path.join(r.dir, 'ENVIRONMENT.md')).catch(() => ''), envIds)) found.push({ ...row, repo: r.name });
    for (const row of parseCi(await corral.readFile(path.join(r.dir, 'ci', 'ci.yml')).catch(() => ''))) found.push({ ...row, ci: true, repo: r.name, envs: SHARED.has(row.key) ? envIds.filter((e) => e !== 'dev') : undefined });
  }
  return found;
}

/** The keys of one repository, as Corral reads them: the shared ones it receives, then its own (which win). */
function keysOf(template, repo, envIds) {
  const out = new Map();
  const add = (scope, key, e) => out.set(key, { key, scope, secret: !!e.secret, optional: !!e.optional, place: e.place || '', note: e.note || '', url: e.url || '', envs: (e.envs?.length ? e.envs : envIds).filter((x) => envIds.includes(x)) });
  for (const [key, e] of Object.entries(template.shared)) if (!Array.isArray(e.repos) || e.repos.includes(repo)) add('shared', key, e);
  for (const [key, e] of Object.entries(template.repos[repo] || {})) add(repo, key, e);
  return [...out.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** Whether the vault holds a value for a key of a repository in an environment: its own first, then the shared one. */
function inVault(inventory, repo, key, env) {
  return [repo, 'shared'].some((scope) => inventory.find((s) => s.scope === scope)?.keys?.find((k) => k.key === key)?.envs?.includes(env));
}

/** Whether the vault says, on purpose, that the key has no value there: in the scope of the repository or in the shared one. */
function undefinedIn(inventory, repo, key, env) {
  return !inVault(inventory, repo, key, env) && [repo, 'shared'].some((scope) => (inventory || []).find((s) => s.scope === scope)?.keys?.find((k) => k.key === key)?.none?.includes(env));
}

/** The entries of the vault that have a value: [{ scope, key, env }]. */
function filledOf(inventory) {
  const out = [];
  for (const s of inventory || []) for (const k of s.keys || []) for (const env of k.envs || []) out.push({ scope: s.scope, key: k.key, env });
  return out;
}
const parseRef = (v) => { const [scope, env, ...rest] = String(v || '').split('|'); const key = rest.join('|'); return scope && env && key ? { scope, env, key } : null; };
/**
 * The values a line can be copied from, for the picker: the same key elsewhere, and those that end like it
 * (EXPO_PUBLIC_SUPABASE_URL, VITE_SUPABASE_URL). Any other key: Copy into the selection.
 */
function sourcesFor(key, filled, envIds) {
  const end = key.split('_').slice(-2).join('_');
  filled = filled.filter((x) => x.key === key || (end.includes('_') && x.key.endsWith(`_${end}`)) || (end.includes('_') && x.key === end));
  const rank = (x) => [x.key === key ? 0 : 1, x.scope === 'shared' ? 0 : 1];
  return [...filled].sort((a, b) => rank(a)[0] - rank(b)[0] || rank(a)[1] - rank(b)[1] || a.scope.localeCompare(b.scope) || a.key.localeCompare(b.key) || envIds.indexOf(a.env) - envIds.indexOf(b.env))
    .map((x) => ({ value: `${x.scope}|${x.env}|${x.key}`, label: x.key, path: [x.scope, x.env], ...(x.key === key ? { hint: 'same key' } : {}) }));
}

module.exports = { FILE, empty, sourceOf, parseEnvironmentDoc, parseCi, merge, starterOf, readTemplate, writeTemplate, readNeeds, keysOf, inVault, undefinedIn, filledOf, parseRef, sourcesFor };
