'use strict';
const crypto = require('node:crypto');
/**
 * The vault beside what is really published on the forge of each repository (GitHub, GitLab, Gitea, Forgejo, read by
 * Corral): the secrets and variables of the repository, of its environments, of Dependabot, and those of the
 * organization (or group) it sees.
 *
 *   missing     the vault has it, Publish would send it there, the forge does not have it
 *   elsewhere   published, but not where Publish puts it (repository instead of environment, or the reverse)
 *   different   a variable whose value on the forge is not the one of the vault (compared inside the vault)
 *   not in the vault   read by the workflows, absent from the vault (on the forge or not)
 *   duplicate   a second copy of a key the vault puts elsewhere: a repository copy every environment overrides, an
 *               environment copy overriding the repository value, a Dependabot copy nothing sends (none read: can
 *               go); a repository copy overriding the organization one (kept: shared by the others)
 *   unused      in a deployment environment no workflow of the repository runs in
 *   pipeline    read by the workflows and not kept in the vault: set on the forge by Corral or by hand (CORRAL_RUNS_ON…)
 *   unread      no workflow of the repository reads it, but the vault has it or the project names it: the code may use
 *               it. Searched in the code of its own repository when asked (one key, the ticked rows, everything); a
 *               candidate of the cleaning only when it is not found there and the vault keeps its value
 *   extra       on the forge, unknown to the vault and to the workflows
 *   Every key of the repository on the forge has a line: none is left out without a word.
 *   conflict    read where only one value fits (the repository), while the vault has two: to choose, nothing is sent there
 *   stale       published more than DRIFT_STALE_DAYS days ago (default 180)
 *
 * Beside each key, its state in the vault for that environment: filled, empty (declared, no value yet) or absent.
 * The cleaning deletes selected removable candidates (Corral asks first, naming each key), publishes
 * selected keys at their planned locations, fills the vault from the table, and copies into the vault a key only
 * the forge holds (a variable with its value; a secret typed again, a forge never gives it back). Never the organization level.
 * Names and dates only: a secret cannot be read back from a forge, and the plugin never sees a value of the vault.
 */
// The environments of the vault that exist on the forge, and their names there: CORRAL_ENVIRONMENTS of Corral, read
// before each command (a Corral without this setting: staging and prod).
let ENVS = ['staging', 'prod'];
let ENV_OF = { staging: 'staging', prod: 'production' };
function setEnvironments(list) {
  const known = (list || []).filter((e) => e.forge);
  if (!known.length) return setEnvironments([{ id: 'staging', forge: 'staging' }, { id: 'prod', forge: 'production' }]);
  ENVS = known.map((e) => e.id); ENV_OF = Object.fromEntries(known.map((e) => [e.id, e.forge]));
}
const names = () => ENVS.map((e) => ENV_OF[e]);
const suffix = (name) => name.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
/** The end of a name that stands for an environment (Gitea, Forgejo): STAGING|PRODUCTION. */
const ends = () => names().map(suffix).sort((a, b) => b.length - a.length).join('|');
const listed = (l) => (l.length > 1 ? `${l.slice(0, -1).join(', ')} and ${l[l.length - 1]}` : l[0]);
const DAY = 86400000;
/** How long, in seconds, what was read of a repository is enough. Corral forgets what the forge said of it as soon as it changes one of its keys. */
const KEPT = 600;
/** How many repositories are remembered: the last ones opened. */
const REMEMBERED = 12;
const refId = (level, environment, key, kind) => JSON.stringify([level, environment || '', key, kind]);
const rowId = x => encodeURIComponent(JSON.stringify([x.repo, x.env, x.level, x.key, x.kind, x.state, x.at?.level, x.at?.environment, x.at?.kind, x.updated || '']));
const safeRemove = x => ['extra', 'duplicate', 'unused', 'unread'].includes(x.state) && !x.relevant && x.at && ['repository', 'environment', 'dependabot'].includes(x.at.level);
/** A copy that can be deleted, with a reason to keep it or not: never the organization, nor one still in service. */
const deletable = x => ['extra', 'duplicate', 'unused', 'unread'].includes(x.state) && x.at && ['repository', 'environment', 'dependabot'].includes(x.at.level);
const copyId = x => JSON.stringify([x.repo, x.key, x.at?.level, x.at?.environment || '', x.at?.kind]);
const publishable = x => ['missing', 'elsewhere', 'different'].includes(x.state) && x.env && x.vault === 'filled';
const fillable = x => x.env && x.vault !== 'filled';
const unique = (rows, key) => [...new Map(rows.map(x => [key(x), x])).values()];
async function selected(args, corral) {
  const ids = new Set(String(args.ids || '').split(',').filter(Boolean));
  if (!ids.size) throw Error('Select at least one row first.');
  const snapshot = await corral.storage.get('selection');
  // a line per key stands for the lines of its copies
  for (const id of [...ids]) if (snapshot?.groups?.[id]) { ids.delete(id); for (const x of snapshot.groups[id]) ids.add(x); }
  const rows = (snapshot?.rows || []).filter(r => ids.has(r.id));
  if (rows.length !== ids.size) throw Error('The selection is out of date. Read again and select the rows.');
  return { rows, last: snapshot.last };
}
/** The table again after a change: the repository changed, compared once more. gone: what was just deleted; said: what to say of it. */
async function after(corral, repo, more = {}) {
  const last = (await corral.storage.get('last')) || {};
  return module.exports.check({ ...last, ...(repo ? { repo } : {}), fresh: 'again', ...more }, corral);
}
/** Deletes copies, 200 at a time (Corral asks, naming each one), and says once each reason of a refusal. */
async function erase(corral, entries) {
  const removed = [], why = new Map();
  for (let i = 0; i < entries.length; i += 200) {
    const r = await corral.forge.remove(entries.slice(i, i + 200));
    removed.push(...(r.removed || []));
    for (const f of r.failed || []) why.set(f.why, [...(why.get(f.why) || []), f.key]);
  }
  for (const [reason, keys] of why) await corral.out(`Not deleted, ${reason}: ${[...new Set(keys)].join(', ')}`, 'bad');
  return { gone: removed, said: removed.length ? `${removed.length} deleted from the forge` : why.size ? 'nothing was deleted' : 'nothing was deleted: not confirmed' };
}
async function reportSkipped(corral, total, eligible) {
  if (total > eligible) await corral.out(`${total - eligible} selected row(s) not eligible for this action (kept).`, 'warn');
}


const needForge = (corral) => { if (!corral.forge) throw new Error('This plugin needs a newer Corral (the forge API, permission forge): update Corral.'); };

const HOW = { read: 'read by the code', computed: 'read under a computed name', named: 'named in the code', config: 'in a settings file', pipeline: 'in a pipeline template', test: 'in the tests only', docs: 'in the documents only' };
/**
 * Where the code of its own repository uses one key: { text, tone, facet, where, how }. `code`: what was searched, on
 * request, { repo: { at, keys: { KEY: [{ file, line, how }] }, computed } }. null when nothing was ever searched.
 */
function placeOf(code, repo, key) {
  if (!code || !Object.keys(code).length) return null;
  const hits = code[repo]?.keys?.[key];
  if (!hits) return { text: 'not searched', tone: '', facet: 'unknown' };
  const best = hits[0], on = String(code[repo].at || '').slice(0, 10);
  if (!best) return { text: 'not found', how: on, tone: '', facet: 'none' };
  const used = ['read', 'computed', 'named'].includes(best.how), where = `${best.file}:${best.line}`, how = HOW[best.how] || best.how;
  return { text: `${where} (${how})`, how: `${how} · ${on}`, tone: used ? 'ok' : 'info', facet: used ? 'code' : 'mention', where };
}
/** Searches keys in the code of their own repository only ({ repo: [keys] }), and keeps the answer. Returns { code, failed }. */
async function search(corral, targets) {
  const code = (await corral.storage.get('code')) || {}, keys = [...new Set(Object.values(targets).flat())];
  if (!keys.length) return { code, failed: [] };
  // what is asked again is forgotten first: a search that fails leaves "not searched", never an old answer
  for (const [repo, list] of Object.entries(targets)) for (const k of list) delete code[repo]?.keys[k];
  const found = await corral.code.usage(keys, { repos: targets }), at = new Date().toISOString();
  for (const [repo, list] of Object.entries(targets)) {
    if (!found.searched.includes(repo)) continue;
    const mine = (code[repo] ||= { keys: {} });
    mine.at = at; mine.computed = found.computed?.[repo]?.[0] || null;
    for (const k of list) mine.keys[k] = (found.usage[k] || []).filter((h) => h.repo === repo).slice(0, 1).map(({ file, line, how }) => ({ file, line, how }));
  }
  await corral.storage.set('code', code);
  return { code, failed: found.failed || [] };
}

/**
 * The keys a few files of the project name outside its pipelines: { KEY: file }, the first one. They say what the code
 * needs without reading the source, which is only searched on request.
 */
const PROJECT_FILES = ['ENVIRONMENT.md', '.env.example', '.env.sample', '.env.template', 'supabase/config.toml', 'wrangler.toml', 'wrangler.jsonc', 'wrangler.json', 'app.config.ts', 'app.config.js', 'app.json', 'eas.json', 'vite.config.ts', 'package.json', 'Dockerfile', 'docker-compose.yml', 'compose.yml'];
async function namedIn(corral, dir) {
  const named = new Map();
  for (const file of PROJECT_FILES) {
    const text = await corral.readFile(`${dir}/${file}`).catch(() => '');
    for (const m of String(text).matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) if (!named.has(m[0])) named.set(m[0], file);
  }
  return named;
}

/** What the forge holds for one repository: { 'repository::KEY': { level, environment, key, kind, updated, value? }, 'environment:production:KEY', 'dependabot::KEY', 'organization::KEY' }. */
async function published(corral, repo, { fresh = true, gone = {} } = {}) {
  const r = await corral.forge.keys(repo, { maxAge: fresh ? 0 : KEPT });
  const found = {};
  for (const x of r.keys || []) found[refId(x.level, x.environment, x.key, x.kind)] = { level: x.level, environment: x.environment || '', key: x.key, kind: x.kind, updated: x.updated || '', value: x.kind === 'variable' ? x.value : undefined };
  // a forge can still list, for a moment, what was just deleted: not shown again, unless it was written since
  const still = {};
  for (const [id, x] of Object.entries(gone)) if (found[id] && found[id].updated === x.updated && Date.now() - x.at < KEPT * 1000) { still[id] = x; delete found[id]; }
  return { found, gone: still, problems: r.problems || [], label: r.label || 'the forge', kind: r.kind };
}

/** The text of the pipelines of a repository, whatever its forge. */
async function workflowsOf(corral, dir) {
  const texts = [];
  for (const sub of ['.github/workflows', '.gitea/workflows', '.forgejo/workflows']) {
    const names = await corral.list(`${dir}/${sub}`).catch(() => []);
    for (const n of names) { const f = n.split('/').pop(); if (/\.ya?ml$/.test(f)) texts.push(await corral.readFile(`${dir}/${sub}/${f}`).catch(() => '')); }
  }
  texts.push(await corral.readFile(`${dir}/.gitlab-ci.yml`).catch(() => ''));
  return texts;
}

/**
 * The names the workflows read, and whether they can be told: { names: Set of 'secret:KEY' and 'variable:KEY', sure }.
 * `sure` is false when a workflow takes its keys without naming them (secrets: inherit, toJSON(secrets), secrets[…]),
 * and on GitLab, where a script reads $KEY without a declaration: no key is then said to be unread.
 */
function readsOf(texts, kind = 'github') {
  const found = new Set();
  let sure = kind !== 'gitlab' && texts.some(x => String(x).trim());
  for (const text of texts) {
    // comments left out: a name in a comment is not read
    const code = String(text).split(/\r?\n/).filter(l => !/^\s*#/.test(l)).join('\n');
    for (const m of code.matchAll(/\b(secrets|vars)(?:\.([A-Za-z_]\w*)|\[\s*'([A-Za-z_]\w*)'\s*\]|\[format\('+([A-Za-z_]\w*?)__\{0\}'+)/g)) {
      const name = m[2] || m[3] || m[4];
      for (const n of [name, name.replace(new RegExp(`__(?:${ends()})$`), '')]) found.add((m[1] === 'secrets' ? 'secret:' : 'variable:') + n);
    }
    // GitLab: the variables a script names
    if (kind === 'gitlab') for (const m of code.matchAll(/\$\{?([A-Za-z_]\w*)/g)) for (const nature of ['secret:', 'variable:']) found.add(nature + m[1]);
    if (/^\s*secrets:\s*inherit\b/m.test(code) || /toJSON\(\s*(?:secrets|vars)\s*\)/i.test(code) || /\b(?:secrets|vars)\[(?!\s*'|format\('+[A-Za-z_]\w*?__\{0\}')/.test(code)) sure = false;
  }
  return { names: found, sure, ...(kind === 'gitlab' ? { loose: true } : {}) };
}

/**
 * The deployment environments the pipelines of a repository run in, read in its workflows (GitHub, Gitea:
 * .github/workflows, .gitea/workflows, .forgejo/workflows; GitLab: .gitlab-ci.yml): a name, or the quoted names of an
 * expression (${{ ... && 'staging' || 'production' }}). null when one of them cannot be read (a variable of GitLab).
 */
async function environmentsOf(corral, dir, read) {
  const texts = read || await workflowsOf(corral, dir);
  const used = new Set();
  let unknown = false;
  for (const text of texts) {
    // Gitea and Forgejo have no environments: Corral's pipeline reads NAME__STAGING there (secrets[format('NAME__{0}', … 'STAGING' …)])
    for (const m of String(text).matchAll(new RegExp(`\\b(?:secrets|vars)(?:\\.[A-Z]\\w*?__(${ends()})\\b|\\[format\\('+\\w+__\\{0\\}'+,([^\\]]*)\\])`, 'g'))) for (const e of m[1] ? [m[1]] : [...m[2].matchAll(/(?:&&|\|\|)\s*'+([A-Z0-9_]+)'/g)].map(q => q[1])) used.add(names().find((n) => suffix(n) === e) || e.toLowerCase());
    for (const m of String(text).matchAll(/^\s*environment:[ \t]*(.*)$(?:\n\s+name:[ \t]*(.*)$)?/gm)) {
      const value = (m[1].trim() || m[2] || '').trim();
      if (!value) continue;
      // the results of an expression (after && or ||), not the arguments of its functions
      const quoted = [...value.matchAll(/(?:&&|\|\||^)\s*(?:'([\w.-]+)'|"([\w.-]+)")/g)].map((q) => q[1] || q[2]);
      if (/\$\{\{/.test(value)) { quoted.forEach((q) => used.add(q)); if (!quoted.length) unknown = true; }
      else if (/\$/.test(value)) unknown = true;
      else used.add(quoted[0] || value.split(/\s/)[0]);
    }
  }
  return unknown ? null : [...used];
}

/** The rows of one repository: what the vault would publish beside what the forge has. */
function drift({ repo, slug, plans, found, inVault, used = null, reads = null, named = new Map(), settings = '', now = Date.now(), staleDays = 180 }) {
  const rows = [];
  const seen = new Set();
  const covered = new Set();
  const age = (d) => (d ? Math.floor((now - Date.parse(d)) / DAY) : null);
  const intended = new Set(ENVS.flatMap((env) => (plans[env]?.entries || []).map((e) => refId(e.level || 'repository', e.level === 'environment' ? e.environment : '', e.key, e.secret ? 'secret' : 'variable'))));
  const byRef = new Map(Object.values(found).map(f => [refId(f.level, f.environment, f.key, f.kind), f]));
  const at = (level, env, key, kind) => byRef.get(refId(level, env, key, kind));
  const where = (level, env) => (level === 'environment' ? `environment ${env}` : level);
  const push = (row) => { const old = row.updated ? age(row.updated) : null; const stale = old !== null && old > staleDays; rows.push({ ...row, repo, slug, age: old, stale, url: settings }); };
  for (const env of ENVS) {
    const plan = plans[env];
    if (!plan) continue;
    for (const e of plan.entries) {
      const level = e.level || 'repository';
      const target = level === 'environment' ? e.environment : '';
      const kind = e.secret ? 'secret' : 'variable';
      const id = refId(level, target, e.key, kind);
      if (seen.has(id)) continue;
      seen.add(id);
      const here = at(level, target, e.key, kind);
      const org = level === 'repository' && at('organization', '', e.key, kind);
      // a copy at another place that is not one of its places
      const other = (level === 'environment' ? [at('repository', '', e.key, kind)] : [...(level === 'organization' ? [at('repository', '', e.key, kind)] : []), ...ENVS.map((x) => at('environment', ENV_OF[x], e.key, kind))]).find((x) => x && !intended.has(refId(x.level, x.environment, x.key, x.kind)));
      const base = { key: e.key, env, kind: e.secret ? 'secret' : 'variable', level: where(level, target) };
      if (here) push({ ...base, state: 'published', updated: here.updated, compare: here.kind === 'variable' ? { repo, key: e.key, env, value: here.value ?? '' } : null });
      else if (org) push({ ...base, state: 'published', detail: 'by the organization', updated: org.updated });
      else if (other) { covered.add(refId(other.level, other.environment, e.key, other.kind)); push({ ...base, state: 'elsewhere', detail: `found at the ${where(other.level, other.environment)} level`, updated: other.updated, at: { level: other.level, environment: other.environment, kind: other.kind } }); }
      else push({ ...base, state: 'missing' });
      if (e.dependabot) {
        const d = at('dependabot', '', e.key, 'secret');
        seen.add(refId('dependabot', '', e.key, 'secret'));
        push({ ...base, kind: 'secret', level: 'dependabot', state: d ? 'published' : 'missing', updated: d?.updated });
      }
    }
    for (const c of plan.conflicts || []) {
      const kind = c.secret ? 'secret' : 'variable', id = refId('repository', '', c.key, kind);
      if (seen.has(id)) continue;
      seen.add(id);
      const here = at('repository', '', c.key, kind);
      push({ key: c.key, env: '', kind, level: 'repository', state: 'conflict', envs: c.envs, detail: `the jobs outside an environment share one value; the vault has several (${c.envs.join(', ')})${here ? ', and the forge has one of them' : ''}`, updated: here?.updated });
    }
    // an environment no pipeline runs in needs nothing, as long as the other one has pipelines
    const idle = used && !used.includes(ENV_OF[env]) && ENVS.some((x) => used.includes(ENV_OF[x]));
    for (const m of plan.missing || []) {
      // its own copy, or one every environment reads; the copy of another environment is that environment's business
      const copy = (level, environment) => at(level, environment, m.key, m.kind);
      const here = copy('environment', ENV_OF[env]) || copy('repository', '') || copy('organization', '') || copy('dependabot', '');
      if (!here && idle) continue;
      const line = `missing:${m.key}:${m.kind}:${here?.level === 'environment' ? here.environment : ''}`;
      if (seen.has(line)) continue;
      seen.add(line);
      push({ key: m.key, env, kind: m.kind, level: here ? where(here.level, here.environment) : '', state: 'novault', detail: here ? 'on the forge only' : 'nowhere', updated: here?.updated, onGithub: !!here, at: here ? { level: here.level, environment: here.environment, kind: here.kind } : null });
      if (here) covered.add(refId(here.level, here.environment, m.key, here.kind));
    }
  }
  // where the vault puts each key, over the environments: the other copies on the forge are duplicates
  const planned = {};
  for (const env of ENVS) for (const e of plans[env]?.entries || []) (planned[JSON.stringify([e.key, e.secret ? 'secret' : 'variable'])] ||= []).push({ env, level: e.level || 'repository', environment: e.level === 'environment' ? e.environment : '', dependabot: !!e.dependabot });
  const known = new Set([...rows.map((r) => r.key), ...inVault]);
  for (const f of Object.values(found)) {
    const id = refId(f.level, f.environment, f.key, f.kind);
    if (seen.has(id) || covered.has(id)) continue;
    const at = { level: f.level, environment: f.environment, kind: f.kind };
    const unusedEnv = f.level === 'environment' && used && !used.includes(f.environment);
    const plan = planned[JSON.stringify([f.key, f.kind])];
    if (f.level === 'organization') {
      // shared by every repository: never deleted from here; said when this repository overrides it
      const over = plan && Object.values(found).find((x) => x.key === f.key && x.kind === f.kind && x.level !== 'organization' && seen.has(refId(x.level, x.environment, x.key, x.kind)));
      if (over) push({ key: f.key, env: '', kind: f.kind, level: 'organization', state: 'duplicate', relevant: true, detail: `overridden by the ${where(over.level, over.environment)} copy of this repository: kept, shared by the others`, updated: f.updated });
      continue;
    }
    if (unusedEnv) { push({ key: f.key, env: '', kind: f.kind, level: where(f.level, f.environment), state: 'unused', relevant: false, detail: `no pipeline of the repository runs in the environment ${f.environment}`, updated: f.updated, at }); continue; }
    if (plan) {
      let detail;
      if (f.level === 'repository') {
        const envs = [...new Set(plan.filter((p) => p.level === 'environment').map((p) => p.environment))];
        detail = plan.some((p) => p.level === 'organization') ? 'the organization has this key; this copy comes before it and hides it' : `the environment${envs.length > 1 ? 's' : ''} ${envs.join(', ')} override${envs.length > 1 ? '' : 's'} it; the vault puts it nowhere at the repository level, so no job reads this copy`;
      } else if (f.level === 'environment') detail = `overrides the repository value in ${f.environment} (the vault puts it at the ${plan[0].level} level): the two may differ`;
      else detail = 'the vault does not send it to Dependabot';
      push({ key: f.key, env: '', kind: f.kind, level: where(f.level, f.environment), state: 'duplicate', relevant: false, detail, updated: f.updated, at });
      continue;
    }
    const line = { key: f.key, env: '', kind: f.kind, level: where(f.level, f.environment), updated: f.updated, at };
    if ((reads?.names.has(`${f.kind}:${f.key}`) || /^CORRAL_/.test(f.key)) && f.level !== 'dependabot') { push({ ...line, state: 'pipeline', relevant: true, detail: 'not kept in the vault' }); continue; }
    const file = named.get(f.key);
    if (known.has(f.key) || file) {
      const other = f.kind === 'secret' ? 'variable' : 'secret';
      const detail = reads?.names.has(`${other}:${f.key}`) ? `the workflows read it as a ${other}`
        : f.level === 'dependabot' ? 'dependabot.yml does not name it'
        : reads && !reads.sure ? 'this pipeline may read it without naming it' : file ? `named in ${file}` : 'the code may use it';
      push({ ...line, state: 'unread', relevant: true, detail });
      continue;
    }
    // where a script reads without a declaration (GitLab), unknown is not useless: said
    push({ ...line, state: 'extra', ...(reads?.loose ? { detail: 'the pipeline file does not name it; a script may read it all the same' } : {}) });
  }
  return rows;
}

const LABEL = { published: 'published', missing: 'missing on the forge', elsewhere: 'not at its level', different: 'different value', novault: 'not in the vault', duplicate: 'duplicate', unused: 'unused environment', pipeline: 'read by the pipeline', unread: 'not read by the pipelines', conflict: 'to choose: two values', extra: 'extra on the forge' };
const TONE = { published: 'ok', missing: 'bad', elsewhere: 'warn', different: 'warn', novault: 'bad', duplicate: 'warn', unused: 'warn', pipeline: 'ok', unread: 'info', conflict: 'bad', extra: 'info' };

/** The state of a key in the vault for one environment: filled, empty (declared, no value) or absent. */
function vaultState(inventory, repo, key, env) {
  for (const scope of [repo, 'shared']) {
    const k = inventory.find((x) => x.scope === scope)?.keys?.find((x) => x.key === key);
    if (k?.envs?.includes(env)) return { state: 'filled', scope };
    if (k?.pending?.includes(env)) return { state: 'empty', scope };
  }
  return { state: 'absent', scope: repo };
}

/** The cells of a row on two lines: what it is, then what explains it. */
function compactCells(x, code) {
  const tone = rowTone(x);
  const environment = /^environment (.+)$/.exec(x.level || '')?.[1];
  const date = x.updated ? `${x.updated.slice(0, 10)}${x.age !== null ? ` (${x.age} d)` : ''}` : '';
  return {
    key: { text: x.key, mono: true, sub: x.kind },
    // the environment of the vault is said when the level does not already say it
    level: { text: environment || x.level || '·', sub: environment ? 'environment' : x.env ? `for ${x.env}` : '' },
    state: { text: LABEL[x.state], tone, sub: [x.detail, date].filter(Boolean).join(' · ') },
    vault: x.vault ? { text: VAULT[x.vault], tone: x.vault === 'filled' ? 'ok' : 'bad' } : '',
    ...(code ? { code: x.code.where ? { text: x.code.where, tone: x.code.tone, sub: x.code.how } : { text: x.code.text, tone: x.code.tone, sub: x.code.how || '' } } : {}),
  };
}
const rowTone = (x) => (x.state === 'duplicate' && x.relevant ? 'info' : x.state === 'published' && (x.stale || x.vault === 'empty') ? 'warn' : TONE[x.state]);

/** The places of each forge, in its own words. GitHub: environments; GitLab: scopes; Gitea and Forgejo: the end of the name. */
const PLACES = {
  github: { one: 'Repository secrets and variables', each: (n) => `Environments ${listed(n)}`, all: 'Organization secrets and variables, for the repositories chosen', rule: 'GitHub: a job sees the keys of the organization, those of the repository, and, when it declares an environment, those of this environment; the closest comes first.' },
  gitlab: { one: 'variables of scope * (every environment)', each: (n) => `variables of scope ${listed(n)}`, all: 'variables of the group, for all its projects', rule: 'GitLab: a variable has a scope; the scope of the environment comes before *, the project before its group. Who reads a variable cannot be told there, so the same value everywhere goes to *, two values to two scopes.' },
  gitea: { one: 'the key under its own name', each: (n) => listed(n.map((x) => `KEY__${suffix(x)}`)), all: 'secrets and variables of the organization, for all its repositories', rule: 'Gitea and Forgejo have no environments: the value of one is kept under a name that ends with it (KEY__STAGING), which the pipeline of Corral reads first.' },
};
PLACES.forgejo = PLACES.gitea;
const GOES = {
  choose: { rank: 0, text: 'To choose', tone: 'bad', title: 'To choose: one place, several values' },
  novault: { rank: 1, text: 'Not in the vault', tone: 'bad', title: 'Read by the pipelines, not in the vault' },
  organization: { rank: 2, text: 'Organization', title: 'One value for several repositories' },
  repository: { rank: 2.5, text: 'One value', title: 'One value for the whole repository' },
  environment: { rank: 3, text: 'One per environment', title: 'One value per environment' },
  both: { rank: 4, text: 'Both', title: 'Both: one value for the checks, one per environment for the deliveries' },
  forge: { rank: 5, text: 'Set on the forge', title: 'Set on the forge itself, on purpose' },
  none: { rank: 6, text: 'Nowhere', tone: 'info', title: 'On the forge, sent by nothing' },
};
/** Where a key goes, from its places in the plans: { goes, why }. */
function goesOf(plans, rows, key, kind) {
  const mine = ENVS.flatMap((e) => (plans[e]?.entries || []).filter((x) => x.key === key && (x.secret ? 'secret' : 'variable') === kind));
  if (rows.some((x) => x.state === 'conflict')) return { goes: 'choose', why: 'read outside the environment jobs' };
  if (mine.some((x) => x.level === 'organization')) return { goes: 'organization', why: mine[0].why || '' };
  const one = mine.some((x) => x.level !== 'environment'), each = mine.some((x) => x.level === 'environment');
  if (one || each) return { goes: one && each ? 'both' : one ? 'repository' : 'environment', why: mine[0].why || '' };
  return { goes: rows.some((x) => x.state === 'novault') ? 'novault' : rows.every((x) => x.state === 'pipeline' || (x.state === 'duplicate' && x.relevant)) ? 'forge' : 'none', why: '' };
}
const SHORT = { published: 'in place', missing: 'missing', elsewhere: 'missing', different: 'other value', novault: 'not in the vault', duplicate: 'extra copy', unused: 'unused environment', pipeline: 'set there', unread: 'not read', conflict: 'to choose', extra: 'unknown' };
/** More environments than columns that stay readable: one column that counts them and names those with something to see. */
const summed = () => ENVS.length > 4;
function summary(cells) {
  const at = names().filter((n) => cells[n]); if (!at.length) return '';
  const right = at.filter((n) => cells[n].text === SHORT.published), wrong = at.filter((n) => !right.includes(n));
  const tone = ['bad', 'warn', 'info'].find((t) => wrong.some((n) => cells[n].tone === t)) || (right.length ? 'ok' : '');
  return { text: `${right.length} of ${names().length} in place`, tone, sub: [...new Set(wrong.map((n) => cells[n].text))].map((t) => `${t}: ${wrong.filter((n) => cells[n].text === t).join(', ')}`).join(' · ') };
}
/** One line per key: where it goes, and what stands at each place. */
function keyRows(all, facts, code, canPlace, canScan = false) {
  const byKey = new Map();
  for (const x of all) { const id = JSON.stringify([x.repo, x.key, x.kind]); (byKey.get(id) || byKey.set(id, []).get(id)).push(x); }
  const groups = {};
  const lines = [...byKey.values()].map((rows) => {
    const { repo, key, kind } = rows[0], f = facts[repo] || {}, words = PLACES[f.kind] || PLACES.github, { goes, why } = goesOf(f.plans || {}, rows, key, kind), g = GOES[goes];
    const cells = {}, worst = (t) => ['bad', 'warn', 'info', 'ok'].find((x) => t.includes(x)) || '';
    const put = (place, cell) => { if (!cells[place] || (cells[place].weak && !cell.weak)) cells[place] = cell; };
    const slot = (x) => /^environment (.+)$/.exec(x.level || '')?.[1] || (x.level || (x.env ? ENV_OF[x.env] : 'repository'));
    for (const x of rows) {
      const extra = [x.vault === 'empty' ? 'empty in the vault' : x.state === 'missing' && x.vault === 'absent' ? 'not in the vault' : '', x.updated && x.state !== 'elsewhere' ? x.updated.slice(0, 10) : '', x.stale ? 'old' : ''].filter(Boolean).join(' · ');
      // read by a pipeline and held nowhere: said for each environment
      if (x.state === 'novault' && !x.level) { for (const e of ENVS) put(ENV_OF[e], { text: SHORT[x.state], tone: rowTone(x), sub: '' }); continue; }
      put(slot(x), { text: SHORT[x.state], tone: rowTone(x), sub: extra });
      if (x.state === 'elsewhere' && x.at) put(x.at.level === 'environment' ? x.at.environment : x.at.level, { text: 'to move', tone: 'warn', sub: '', weak: true });
    }
    // where a value is expected and nothing was said: the vault has none for this environment
    if (['environment', 'both'].includes(goes)) for (const e of ENVS) if (!cells[ENV_OF[e]]) put(ENV_OF[e], { text: 'no value', tone: '', sub: `vault: nothing for ${e}` });
    const cell = (place) => cells[place] || '';
    const others = Object.keys(cells).filter((k) => !['repository', 'organization', ...names()].includes(k)).map((k) => `${k}: ${cells[k].text}`).join(' · ');
    const id = encodeURIComponent(JSON.stringify(['key', repo, key, kind])); groups[id] = rows.map(rowId);
    const send = ENVS.filter((e) => rows.some((x) => x.complete && publishable(x) && x.env === e)), away = rows.filter((x) => x.complete && x.at && x.at.level !== 'organization' && ['extra', 'duplicate', 'unused', 'unread'].includes(x.state)); // one to move is still in service: Publish removes it once its place has the value
    const copy = rows.find((x) => x.complete && x.state === 'novault' && x.onGithub && x.env && x.at), fill = rows.filter((x) => x.complete && x.env && x.vault !== 'filled' && x !== copy).flatMap((x) => (x.state === 'novault' && !x.level ? ENVS.map((env) => ({ ...x, env })) : [x]));
    const pin = ENVS.map((e) => f.plans?.[e]?.pins?.[key]).find(Boolean) || {}, inVault = ['choose', 'organization', 'repository', 'environment', 'both'].includes(goes);
    const actions = [];
    const choose = canPlace && inVault && { label: goes === 'choose' ? 'Choose the value' : 'Change its place', icon: 'config', ...(goes === 'choose' ? { text: true } : {}), command: 'place', args: { repo, key }, confirm: `${key} · ${repo}. Follow the pipelines: Corral puts it where it is read. One value: every job reads the same. One per environment: only the deliveries read it, a check without environment does not see it. Organization: one value for the repositories that share this key${f.org?.allowed ? '' : `; not possible now (${f.org?.why || 'plan of the forge'}), so it stays at the repository and moves by itself the day it is`}.`,
      fields: [{ id: 'place', label: 'Place', type: 'select', value: pin.place || 'auto', options: [{ value: 'auto', label: 'Follow the pipelines (recommended)' }, { value: 'repository', label: `One value: ${words.one}` }, { value: 'environment', label: `One per environment: ${words.each(names())}` }, { value: 'organization', label: `Organization: ${words.all}${f.org?.allowed ? '' : ' (later)'}` }] },
        { id: 'from', label: 'Which value for the one place, when the environments differ', type: 'select', value: pin.from || 'none', options: [{ value: 'none', label: 'not chosen' }, ...ENVS.map((e) => ({ value: e, label: `the one of ${e}` }))] }] };
    if (goes === 'choose' && choose) actions.push(choose);
    if (send.length) actions.push({ label: 'Put in its place', icon: 'upload', command: 'settle', args: { repo, key, envs: send.join(',') } });
    if (copy) actions.push(importAction(copy));
    if (fill.length) actions.push(fill.length > 1 ? fillAllAction(fill) : fillAction(fill[0]));
    if (goes !== 'choose' && choose) actions.push(choose);
    if (away.length) actions.push({ label: away.length > 1 ? `Delete ${away.length} copies` : `Delete the copy (${away[0].at.environment || away[0].at.level})`, icon: 'trash', command: 'remove-copies', args: { repo, key, at: JSON.stringify(away.map((x) => ({ ...x.at, level: x.at.level, environment: x.at.environment || '' }))) },
      confirm: `${key} · ${repo}: ${away.map((x) => `${x.at.environment || x.at.level}: ${LABEL[x.state]}${x.detail ? ` (${x.detail})` : ''}`).join('; ')}` });
    const place = rows.find((x) => x.code)?.code;
    if (canScan) actions.push(scanAction(repo, key, !!place && place.facet !== 'unknown'));
    return { rank: g.rank, repo, key, row: {
      id, tone: worst(rows.map(rowTone)), url: rows[0].url, urlTitle: 'Secrets and variables on the forge', actions,
      facets: { group: `${g.title}${goes === 'repository' ? ` · ${words.one}` : goes === 'environment' ? ` · ${words.each(names())}` : goes === 'organization' ? ` · ${words.all}` : ''}`, goes, state: [...new Set(rows.flatMap((x) => [x.state, ...(x.stale ? ['stale'] : []), ...(x.vault && x.vault !== 'filled' ? [`vault-${x.vault}`] : [])]))], repo, kind, ...(place ? { code: place.facet } : {}) },
      cells: { key: { text: key, mono: true, sub: kind }, goes: { text: g.text, tone: g.tone || 'ok', sub: [pin.place === 'organization' && goes === 'repository' ? why : pin.place || pin.from ? `your choice${pin.from ? ` (value of ${pin.from})` : ''}` : why, others].filter(Boolean).join(' · ') }, organization: cell('organization'), repository: cell('repository'), ...(summed() ? { environments: summary(cells) } : Object.fromEntries(names().map((n) => [n, cell(n)]))), ...(code ? { code: place?.where ? { text: place.where, tone: place.tone, sub: place.how } : { text: place?.text || '', tone: place?.tone || '', sub: place?.how || '' } } : {}) },
    } };
  });
  lines.sort((a, b) => a.rank - b.rank || a.key.localeCompare(b.key));
  return { rows: lines.map((x) => x.row), groups };
}
const importAction = (x) => (x.at.kind === 'variable'
  ? { label: 'Copy to the vault', icon: 'download', command: 'import', args: { repo: x.repo, scope: x.scope, key: x.key, env: x.env, level: x.at.level, environment: x.at.environment || '' },
    confirm: `${x.key}: the value of the forge (${x.level}) written into the vault for ${x.env} (${x.scope}) by Corral` }
  : { label: 'Copy to the vault', icon: 'download', command: 'import', args: { repo: x.repo, scope: x.scope, key: x.key, env: x.env, level: x.at.level, environment: x.at.environment || '', secret: '1' },
    confirm: `${x.key}: a forge never gives back the value of a secret. Paste it to keep it in the vault (${x.scope} · ${x.env}); empty, the key is declared there, to fill.`,
    fields: [{ id: 'value', label: `${x.key} (${x.env})`, type: 'password', placeholder: 'empty: declared in the vault, to fill' }] });
const scanAction = (repo, key, again) => ({ label: again ? 'Search again in the code' : `Search in the code of ${repo}`, icon: 'search', command: 'scan', args: { repo, key } });
const fillAction = (x) => ({ label: `Fill (${x.env})`, icon: 'edit', command: 'fill', args: { repo: x.repo, scope: x.scope, key: x.key, env: x.env, secret: x.kind === 'secret' ? '1' : '' },
  confirm: `${x.key} · ${x.scope} · ${x.env}: written into the vault by Corral`, fields: [{ id: 'value', label: `${x.key} (${x.env})`, type: x.kind === 'secret' ? 'password' : 'text' }] });

/** The same key in several environments: one form, a field for each. */
const fillAllAction = (l) => ({ label: 'Fill', icon: 'edit', command: 'fill', args: { repo: l[0].repo, scope: l[0].scope, key: l[0].key, envs: l.map((x) => x.env).join(','), secret: l[0].kind === 'secret' ? '1' : '' },
  confirm: `${l[0].key} · ${l[0].scope}: written into the vault by Corral; a field left empty is not touched`, fields: l.map((x) => ({ id: `value-${x.env}`, label: `${x.key} (${x.env})`, type: x.kind === 'secret' ? 'password' : 'text' })) });

const RANK = { filled: 0, empty: 1, absent: 2 };
const VAULT = { filled: 'filled', empty: 'empty (no value)', absent: 'absent' };

const ago = (at) => { const m = Math.floor((Date.now() - Date.parse(at)) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `on ${String(at).slice(0, 16).replace('T', ' ')} UTC`; };

/** What was read of each repository: { name: { at, stamp, ... } }, the last ones opened. */
const remembered = async (corral) => (await corral.storage.get('table'))?.parts || {};
async function remember(corral, part) {
  const parts = await remembered(corral);
  delete parts[part.repo];
  await corral.storage.set('table', { parts: Object.fromEntries([...Object.entries(parts).slice(1 - REMEMBERED), [part.repo, part]]) });
}
/** What the screen draws, from what is known of the repository shown (nothing yet, sometimes). */
function tableOf(base, part) {
  return {
    ...base, at: part?.at || '', rows: part?.rows || [], facts: part?.facts ? { [part.repo]: part.facts } : {},
    skipped: part?.skipped || part?.error ? [`${part.repo}: ${part.skipped || part.error}`] : [],
    problems: [...(part?.problems || []).map((p) => `${part.repo}: ${p}`), ...(part?.rows && !part.complete && !part.old ? [`${part.repo}: incomplete scan, changes disabled`] : [])],
  };
}

/** The screen, from what was read on the forge (`table`) and what was searched in the code (`searched`). Nothing is read here. */
async function show(table, searched, corral, { keep = true } = {}) {
    const { last, staleDays, repos, facts, skipped, problems, at, said } = table, { repo, view = '' } = last;
    // a Corral that keeps the place of a key: the line per key
    const canPlace = typeof corral.vault.place === 'function';
    const keysView = canPlace && view !== 'copies';
    const canScan = !!corral.code?.usage;
    const all = table.rows.map((x) => ({ ...x, code: canScan ? placeOf(searched, x.repo, x.key) : null }));
    // no column before the first search
    const code = all.some((x) => x.code && x.code.facet !== 'unknown') ? searched : null;
    if (!code) for (const x of all) x.code = null;
    for (const x of all) {
      // unknown to the vault and to the pipelines, but the code names it
      if (x.state === 'extra' && x.code?.where) Object.assign(x, { state: 'unread', relevant: true, detail: '', vault: x.vault || 'absent' });
      if (x.state !== 'unread') continue;
      if (x.code?.where) x.detail = String(x.detail || '').replace(/^(named in [^;]*|the code may use it)(; )?/, '');
      else if (x.code?.facet === 'none' && x.detail === 'the code may use it') {
        const at = searched[x.repo].computed;
        x.detail = at ? `not found in the code, which also reads names it builds (${at.file}:${at.line})` : 'not found in the code of this repository';
        // a secret cannot be read back from a forge: the only copy of a value is never a candidate of the bulk cleaning
        if (!at && x.vault === 'filled') x.relevant = false;
      }
      if (x.vault !== 'filled') x.detail = [x.detail, 'its value is not in the vault, the forge has the only copy'].filter(Boolean).join('; ');
    }
    // a Corral that fits the tables in the window: five columns of two lines, the repository as a heading
    const compact = !!corral.version;
    // by key, so that the environments of one key stand together
    if (compact) all.sort((a, b) => a.key.localeCompare(b.key) || String(a.level).localeCompare(String(b.level)));
    const rows = all.map((x) => {
      const actions = [];
      const onForge = x.complete && x.state === 'novault' && x.onGithub && x.env && x.at;
      if (onForge) actions.push(importAction(x));
      if (x.complete && x.env && x.vault !== 'filled' && !onForge)
        actions.push({ ...fillAction(x), label: 'Fill' });
      if (x.complete && ['missing', 'elsewhere', 'different'].includes(x.state) && x.env && x.vault === 'filled')
        actions.push({ label: 'Publish', icon: 'upload', command: 'publish', args: { repo: x.repo, env: x.env, key: x.key } });
      if (x.complete && x.at && ['extra', 'elsewhere', 'novault', 'duplicate', 'unused', 'unread'].includes(x.state) && x.at.level !== 'organization')
        actions.push({ label: 'Delete from the forge', icon: 'trash', command: 'remove', ...(x.state === 'unread' ? { confirm: `${x.key}: no pipeline reads it, ${x.code?.where ? `but it is used in ${x.code.where}` : 'but the code or a service may rely on it'}. Delete this copy from the forge all the same?` } : {}), args: { repo: x.repo, key: x.key, level: x.at.level, environment: x.at.environment || '', kind: x.at.kind } });
      if (canScan) actions.push(scanAction(x.repo, x.key, !!x.code && x.code.facet !== 'unknown'));
      return {
        id: rowId(x),
        tone: rowTone(x),
        url: x.url, urlTitle: 'Secrets and variables on the forge',
        facets: { state: [x.state, ...(x.stale ? ['stale'] : []), ...(x.vault && x.vault !== 'filled' ? ['vault-' + x.vault] : [])], repo: x.repo, kind: x.kind, level: x.level, env: x.env || 'none', ...(x.code ? { code: x.code.facet } : {}) },
        actions,
        cells: compact ? compactCells(x, code) : {
          key: x.key, repo: x.repo, env: x.env || '·', level: x.level || '·',
          state: LABEL[x.state] + (x.detail ? ` (${x.detail})` : ''),
          vault: x.vault ? { text: VAULT[x.vault], tone: x.vault === 'filled' ? 'ok' : 'bad' } : '·',
          ...(code ? { code: { text: x.code.text, tone: x.code.tone } } : {}),
          kind: x.kind, updated: x.updated ? `${x.updated.slice(0, 10)}${x.age !== null ? ` (${x.age} d)` : ''}` : '·',
        },
      };
    });
    // what nothing reads: extras, duplicates no job reads, keys of an environment no pipeline runs in
    const records = unique(all.map(x => ({ id: rowId(x), repo: x.repo, key: x.key, env: x.env, scope: x.scope, kind: x.kind, at: x.at, state: x.state, vault: x.vault, detail: x.detail || '', complete: !!x.complete, removable: !!(x.complete && safeRemove(x)), deletable: !!(x.complete && deletable(x)), toSearch: !!(x.complete && x.at && ['extra', 'unread'].includes(x.state)), publishable: !!(x.complete && publishable(x)), fillable: !!(x.complete && fillable(x)) })), x => x.id);
    const lines = keysView ? keyRows(all, facts, code, canPlace, canScan) : null;
    if (keep) await corral.storage.set('selection', { last, rows: records, ...(lines ? { groups: lines.groups } : {}) });
    const count = (s) => all.filter((x) => x.state === s).length;
    const tabs = canPlace ? [{ label: 'One line per key', icon: 'key', navigation: true, active: keysView, command: 'check', args: { repo: repo || '', view: 'keys' } }, { label: 'Every copy', icon: 'layers', navigation: true, active: !keysView, command: 'check', args: { repo: repo || '', view: 'copies' } }] : [];
    const result = {
      view: {
        kind: 'table', title: 'Vault and forge', icon: 'lock', repo: repo || '', select: true, selectionScope: 'visible', ...(canPlace ? { viewKey: keysView ? 'keys' : 'copies' } : {}),
        notes: !repo ? [] : [said, at ? `read ${ago(at)}` : 'not read yet', [[count('conflict'), 'to choose'], [count('missing'), 'missing'], [count('novault'), 'not in the vault'], [count('different'), 'different'], [count('elsewhere'), 'elsewhere'], [all.filter((x) => x.state === 'duplicate' && !x.relevant).length, 'duplicate'], [count('unused'), 'in an unused environment'], [count('unread'), 'not read by the pipelines'], [count('extra'), 'extra'], [all.filter((x) => x.vault === 'empty').length, 'empty in the vault'], [all.filter((x) => x.stale).length, `older than ${staleDays} days`]].filter(([n]) => n).map(([n, what]) => `${n} ${what}`).join(', ') || (at ? 'everything is in place' : '')].filter(Boolean),
        filters: [
          { id: 'state', label: 'State', options: Object.keys(LABEL).map((k) => ({ value: k, label: LABEL[k] })).concat([{ value: 'stale', label: `older than ${staleDays} days` }, { value: 'vault-empty', label: 'empty in the vault' }, { value: 'vault-absent', label: 'absent from the vault' }]) },
          { id: 'kind', label: 'Kind', options: ['secret', 'variable'].map(x => ({ value: x, label: x })) },
          { id: 'level', label: 'Level', options: [...new Set(all.map(x => x.level).filter(Boolean))].sort().map(x => ({ value: x, label: x })) },
          ...(code ? [{ id: 'code', label: 'In the code', options: [{ value: 'code', label: 'used by the code' }, { value: 'mention', label: 'settings, tests or documents only' }, { value: 'none', label: 'not found' }, { value: 'unknown', label: 'not searched' }] }] : []),
          { id: 'env', label: 'Vault environment', options: [...ENVS, 'none'].map(x => ({ value: x, label: x })) },
        ],
        columns: compact ? [{ id: 'key', label: 'Key', width: 26 }, { id: 'level', label: 'Where', width: 14 }, { id: 'state', label: 'Forge', state: true, width: 25 }, { id: 'vault', label: 'Vault', width: 11 }, ...(code ? [{ id: 'code', label: 'In the code', width: 24 }] : [])] : [{ id: 'key', label: 'Key', mono: true }, { id: 'repo', label: 'Repository' }, { id: 'env', label: 'Env' }, { id: 'level', label: 'Level' }, { id: 'state', label: 'Forge', state: true }, { id: 'vault', label: 'Vault', state: true }, ...(code ? [{ id: 'code', label: 'In the code', state: true }] : []), { id: 'kind', label: 'Kind' }, { id: 'updated', label: 'Published' }],
        rows,
        problems: [...skipped, ...problems].slice(0, 8),
        empty: !repos.length ? 'Nothing to compare: no cloned repository of the fleet.' : !repo ? 'Choose a repository: only that one is read.' : at ? 'No key, in the vault or on the forge.' : skipped.length ? 'Not read.' : `Reading ${repo}…`,
        actions: [
          ...tabs,
          // a list in the bar; an older Corral shows a button that opens the same list
          ...(repos.length ? [{ label: repo ? `Repository: ${repo}` : 'Choose a repository', icon: 'repo', kind: repo ? '' : 'primary', inline: true, command: 'check', args: view ? { view } : {}, fields: [{ id: 'repo', label: 'Repository', type: 'select', value: repo || '', options: [...(repo ? [] : [{ value: '', label: 'Choose a repository…' }]), ...repos.map((x) => ({ value: x, label: x }))] }] }] : []),
          ...(repo ? [{ label: 'Read again', icon: 'refresh', command: 'check', args: { repo, ...(view ? { view } : {}), fresh: 'yes' }, title: `Reads ${repo} on its forge now. Otherwise what was read is kept ten minutes, and read again as soon as one of its keys is changed from here.` }] : []),
          ...(!repo ? [] : [
          ...(canScan ? [{ label: 'Search the selection in the code', icon: 'search', command: 'scan', selection: true, title: 'Each ticked key, searched in the code of this repository.' }, { label: 'Search everything in the code', icon: 'search', command: 'scan', args: {}, title: 'Every key of the table, in the code of this repository. The forge is not read again.' }] : []),
          { label: 'Delete the selection', icon: 'trash', kind: 'danger', command: 'cleanup', selection: true, title: 'The forge and the code of the repository are read again, then the ticked copies go: what nothing reads after one confirmation, what has a reason to stay only if you say so. Nothing at the organization level, nor a copy still in service.' },
          { label: 'Publish selection', icon: 'upload', command: 'publish-selected', selection: true, title: 'Publish selected filled keys needing publication, grouped by environment.' },
          { label: 'Copy / declare selection', icon: 'download', command: 'fill-selected', selection: true, title: 'Copy selected variable values when available; declare secrets to fill without replacing a value.' },
          ]),
        ],
        foot: 'Filter the table, then tick individual rows or the header checkbox. Bulk operations affect selected eligible rows only. GitHub, GitLab, Gitea or Forgejo, through Corral. Secrets cannot be read back from a forge: they are compared by name and date; variables are compared with the vault by Corral, without any value reaching the plugin. Duplicate: a second copy of a key the vault puts elsewhere (an environment copy overrides the repository one, the repository one overrides the organization); one that no job reads can go. Unused environment: no workflow of the repository runs in it. Not read by the pipelines: no workflow names it, but the code may use it. In the code: searched on request, for one key, the ticked rows or everything, in the repository that holds the key and nowhere else (git grep, any language), with the date of the search. The cleaning searches again just before, and takes such a key only when it is not found and the vault keeps its value. Read by the pipeline: set on the forge itself (the runners of Corral, for example), kept. Delete asks Corral first and never touches the organization level.',
      },
    };
    if (!lines) return result;
    const used = [...new Set(Object.values(facts).map((f) => (PLACES[f.kind] || PLACES.github).rule))], v = result.view;
    // the organization has its column as soon as it can hold a key, or holds one
    const places = [...(lines.rows.some((l) => l.cells.organization) || Object.values(facts).some((f) => f.org.allowed) ? [{ id: 'organization', label: Object.values(facts).every((f) => f.kind === 'gitlab') ? 'Group' : 'Organization' }] : []), { id: 'repository', label: 'Repository' }, ...(summed() ? [{ id: 'environments', label: 'Environments' }] : names().map((n) => ({ id: n, label: n, env: true })))];
    Object.assign(v, {
      group: 'group', rows: lines.rows,
      columns: [{ id: 'key', label: 'Key', width: 23 }, { id: 'goes', label: 'Goes to', width: 18 }, ...places.map((c) => ({ ...c, width: Math.floor((code ? 41 : 59) / places.length) })), ...(code ? [{ id: 'code', label: 'In the code', width: 18 }] : [])],
      filters: [{ id: 'goes', label: 'Goes to', options: Object.entries(GOES).map(([value, g]) => ({ value, label: g.text })) }, ...v.filters.filter((f) => !['level', 'env'].includes(f.id))],
      foot: `One line per key. Goes to: its place, decided by who reads it. Read by a job without an environment (checks, installs): one value for the whole repository. Read by the deliveries only: one value per environment. Organization: chosen by you, one value for the repositories that share a key of the vault. Your own choice comes first and is kept in corral.vault-places.json. ${used.join(' ')} The place does not change when a value does. Put in its place: Publish of Corral, which then offers to remove the copies left behind. Extra copy, to move: at a place that is not its own. Every copy: the detail, one line per secret or variable of the forge.`,
    });
    return result;
}

/** One repository, read: its keys on the forge, its place in the plans of the vault, its pipelines. The only place that asks the forge. */
async function readOne(corral, r, { inventory, staleDays, fresh, texts, gone = {} }) {
  const info = await corral.forge.info(r.name).catch((e) => ({ error: e.message }));
  if (info.error) return { repo: r.name, skipped: info.error };
  const slug = `${info.org}/${info.repo}`, plans = {};
  await Promise.all(ENVS.map(async (env) => {
    const plan = plans[env] = await corral.vault.targets(r.name, env).catch(() => null);
    if (info.kind === 'github' && plan) { plan.entries = (plan.entries || []).filter((e) => e.referenced !== false); plan.conflicts = (plan.conflicts || []).filter((c) => c.referenced !== false); }
  }));
  const [{ found, problems, gone: still }, read, named] = await Promise.all([published(corral, r.name, { fresh: fresh || !!Object.keys(gone).length, gone }), texts || workflowsOf(corral, r.dir).catch(() => []), namedIn(corral, r.dir)]);
  const inVault = new Set(inventory.filter((s) => ['shared', r.name].includes(s.scope)).flatMap((s) => (s.keys || []).map((k) => k.key)));
  const complete = ENVS.every((e) => plans[e]) && !problems.length;
  const rows = drift({ repo: r.name, slug, plans, found, inVault, used: await environmentsOf(corral, r.dir, read).catch(() => null), reads: readsOf(read, info.kind), named, settings: info.settings, staleDays });
  // variables: their value on the forge against the vault, compared by Corral (no value comes back)
  const compares = rows.filter((x) => x.compare);
  if (compares.length) {
    const states = await corral.vault.compare(compares.map((x) => x.compare)).catch(() => []);
    compares.forEach((x, i) => { if (states[i]?.state === 'different') x.state = 'different'; });
  }
  for (const x of rows) {
    delete x.compare;
    x.complete = complete;
    // a copy outside the plan: the environment it stands in, or the best state over the environments at the repository level
    const envs = x.env ? [x.env] : x.state === 'unread' ? (x.at?.environment ? ENVS.filter((e) => ENV_OF[e] === x.at.environment) : ENVS) : [];
    const v = envs.map((e) => vaultState(inventory, x.repo, x.key, e)).sort((a, b) => RANK[a.state] - RANK[b.state])[0] || null;
    x.vault = v?.state || '';
    x.scope = v?.scope || x.repo;
  }
  return { repo: r.name, complete, rows, problems, gone: still, facts: { kind: info.kind, label: info.label, plans, org: { allowed: !!info.orgLevel, why: info.orgWhy || '' } } };
}

module.exports = {
  drift, published, vaultState, keyRows, goesOf, PLACES, placeOf, workflowsOf, environmentsOf, readsOf,

  /**
   * The table of one repository: the one given, else the last one shown, else the only one there is. Nothing else is
   * read. view: `keys`, a line per key (default), or `copies`, a line per copy. What was read less than ten minutes ago is
   * shown as it is, unless the vault or the pipelines moved; fresh: `yes` asks the forge, `again` compares once more after
   * a change made from here (Corral then asks the forge only if one of its keys changed).
   */
  async check({ repo = '', view = '', fresh = '', gone = [], said = '' } = {}, corral) {
    needForge(corral);
    const [staleText, before, parts, code, fleet] = await Promise.all([corral.env('DRIFT_STALE_DAYS'), corral.storage.get('last'), remembered(corral), corral.storage.get('code').then((x) => x || {}), corral.fleet().then((l) => l.filter((r) => r.cloned && r.enabled !== false))]);
    const staleDays = Number(staleText) || 180, named = (n) => fleet.find((r) => r.name === n);
    const r = repo ? named(repo) : named(before?.repo) || (fleet.length === 1 ? fleet[0] : null);
    if (repo && !r) await corral.out(`${repo}: not a cloned repository of the fleet.`, 'warn');
    const last = { repo: r?.name || '', ...(view ? { view } : {}) }, base = { last, staleDays, said: typeof said === 'string' ? said : '', repos: fleet.map((x) => x.name).sort((a, b) => a.localeCompare(b)) };
    await corral.storage.set('last', last);
    if (!r) return show(tableOf(base, null), code, corral);
    const [inventory, texts] = await Promise.all([corral.vault.inventory(), workflowsOf(corral, r.dir).catch(() => [])]);
    // what the lines depend on, on this computer: names and states only
    const stamp = crypto.createHash('sha256').update(JSON.stringify([inventory.filter((s) => ['shared', r.name].includes(s.scope)), texts, ENVS, ENV_OF, staleDays])).digest('hex');
    const known = parts[r.name];
    if (!fresh && known?.complete && known.stamp === stamp && Date.now() - Date.parse(known.at) < KEPT * 1000) return show(tableOf(base, known), code, corral);
    // what is known is shown at once, without the actions that change something
    if (corral.show) await corral.show({ ...(await show(tableOf(base, known?.rows ? { ...known, old: true, rows: known.rows.map((x) => ({ ...x, complete: false })) } : null), code, corral, { keep: false })).view, line: `reading ${r.name}` });
    const hidden = { ...known?.gone };
    for (const g of Array.isArray(gone) ? gone : []) {
      const id = refId(g.level, g.environment, g.key, g.kind), was = known?.rows?.find((x) => x.key === g.key && x.at && refId(x.at.level, x.at.environment, x.key, x.at.kind) === id);
      if (was) hidden[id] = { updated: was.updated || '', at: Date.now() };
    }
    const at = new Date().toISOString(), part = await readOne(corral, r, { inventory, staleDays, fresh: fresh === 'yes', texts, gone: hidden }).catch((e) => ({ repo: r.name, error: e.message }));
    // out of reach: what was known stays, without the actions that change something
    if (part.error || part.skipped) return show(tableOf(base, { ...known, ...part, old: true, rows: (known?.rows || []).map((x) => ({ ...x, complete: false })) }), code, corral);
    // kept (without a value), so that a search in the code does not read the forge again
    await remember(corral, { at, stamp, ...part });
    return show(tableOf(base, { at, ...part }), code, corral);
  },

  /** On request: where the code of a repository uses its keys. One key ({ repo, key }), the ticked rows ({ ids }) or everything. */
  async scan({ repo = '', key = '', ids = '' }, corral) {
    if (!corral.code?.usage) throw new Error('The search in the code needs a newer Corral.');
    const last = (await corral.storage.get('last')) || {}, part = (await remembered(corral))[repo || last.repo];
    if (!part?.rows) return module.exports.check({ ...last, ...(repo ? { repo } : {}) }, corral);
    const rows = key ? [{ repo: part.repo, key }] : ids ? (await selected({ ids }, corral)).rows : part.rows, targets = {};
    for (const x of rows) (targets[x.repo] ||= new Set()).add(x.key);
    for (const n of Object.keys(targets)) targets[n] = [...targets[n]];
    await corral.out(`Searching the code of ${Object.keys(targets).join(', ')}…`, 'dim');
    const { failed } = await search(corral, targets);
    for (const f of failed) await corral.out(`${f.repo}: not searched (${f.why})`, 'warn');
    return module.exports.check(last, corral);
  },

  /** The choice of the person for a key: its place, and the environment whose value the repository gets. Corral asks, then keeps it. */
  async place({ repo, key, place = 'auto', from = 'none' }, corral) {
    if (!corral.vault.place) throw new Error('This choice needs a newer Corral.');
    if (await corral.vault.place(repo, key, place === 'auto' ? '' : place, from === 'none' ? '' : from)) await corral.out(`${key} · ${repo}: choice kept. Put in its place sends it there.`, 'ok');
    return after(corral, repo);
  },

  /** Publish for one key, in each environment that needs it. */
  async settle({ repo, key, envs = '' }, corral) {
    const list = String(envs).split(',').filter((e) => ENVS.includes(e));
    if (!repo || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key || '') || !list.length) throw new Error('A repository, a key and its environments.');
    for (const env of list) {
      const r = await corral.forge.publish(repo, env, [key], 'Vault and forge: the key at its place');
      for (const f of r.failed || []) await corral.out(`${key} · ${env}: ${f.why}`, 'bad');
      if (r.sent?.length) await corral.out(`${key} · ${env}: sent`, 'ok');
    }
    return after(corral, repo);
  },

  /** The copies of one key that stand at a place that is not its own. */
  async 'remove-copies'({ repo, key, at = '[]' }, corral) {
    needForge(corral);
    const list = JSON.parse(at).filter((x) => ['repository', 'environment', 'dependabot'].includes(x.level)).map((x) => ({ repo, key, level: x.level, environment: x.environment || '', kind: x.kind }));
    if (!repo || !key || !list.length) throw new Error('A repository, a key and its copies.');
    return after(corral, repo, await erase(corral, list));
  },

  /** Publish of Corral (its review first) for one repository and one environment, for one key when given. */
  async publish({ repo, env, key = '' }, corral) {
    if (!repo || !ENVS.includes(env)) throw new Error(`A repository and an environment (${ENVS.join(', ')}).`);
    if (key && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`${key}: not a key name`);
    await corral.run(`vault publish --repo ${repo} --env ${env}${key ? ` --only ${key}` : ''}`);
    return after(corral, repo);
  },

  /**
   * A key the workflows read and only the forge holds, brought into the vault: a variable with its value read on the
   * forge (by Corral, at the level it was found), a secret with the value typed (a forge never gives it back) or
   * declared to fill. Corral asks before writing; what the vault already holds is kept.
   */
  async import({ repo, scope, key, env, level = 'repository', environment = '', secret = '', value = '' }, corral) {
    needForge(corral);
    if (!key || !ENVS.includes(env)) throw new Error(`A key and an environment (${ENVS.join(', ')}).`);
    if (level === 'environment' && environment !== ENV_OF[env]) throw new Error(`${key}: the value of ${environment} does not go into ${env}`);
    let v = String(value).trim();
    if (secret !== '1') {
      const found = (await corral.forge.keys(repo)).keys?.find((x) => x.key === key && x.kind === 'variable' && x.level === level && (x.environment || '') === environment);
      if (!found) throw new Error(`${key}: no longer on the forge at the ${level}${environment ? ` ${environment}` : ''} level`);
      v = String(found.value ?? '');
    }
    const r = await corral.vault.fill([{ scope: scope || repo, key, env, value: v, secret: secret === '1' }]);
    await corral.out(`${key} · ${env}: ${r.set?.length ? 'copied into the vault' : r.pending?.length ? 'declared in the vault, still empty' : 'already in the vault (kept)'}`, 'ok');
    return after(corral, repo);
  },

  /** One value written into the vault by Corral (which asks first); empty: declared, to fill later. `envs`: one value for each. */
  async fill(args, corral) {
    const { repo, scope, key, env, envs = '', value = '', secret = '' } = args;
    if (envs) {
      const typed = String(envs).split(',').filter((e) => ENVS.includes(e) && String(args[`value-${e}`] || '').trim());
      if (!key || !typed.length) throw new Error('A key and at least one value.');
      const r = await corral.vault.fill(typed.map((e) => ({ scope: scope || repo, key, env: e, value: String(args[`value-${e}`]).trim(), secret: secret === '1' })));
      await corral.out(`${key}: ${r.set?.length || 0} written to the vault, ${r.kept?.length || 0} kept`, 'ok');
      return after(corral, repo);
    }
    if (!key || !ENVS.includes(env)) throw new Error(`A key and an environment (${ENVS.join(', ')}).`);
    const r = await corral.vault.fill([{ scope: scope || repo, key, env, value: String(value).trim(), secret: secret === '1' }]);
    await corral.out(`${key} · ${env}: ${r.set?.length ? 'written to the vault' : r.pending?.length ? 'declared, still empty' : 'already in the vault (kept)'}`, 'ok');
    return after(corral, repo);
  },

  /** Deletes one secret or variable from the forge (Corral asks first; never at the organization level). */
  async remove({ repo, key, level, environment = '', kind }, corral) {
    needForge(corral);
    if (!repo || !key || !level) throw new Error('A repository, a key and a level.');
    return after(corral, repo, await erase(corral, [{ repo, key, level, environment, kind }]));
  },

  /**
   * The ticked rows, deleted from the forge. The forge and the code are read again first. What nothing reads goes; what
   * has a reason to stay is named with it, and goes only on a second yes; the rest is kept, and said.
   */
  async cleanup(args, corral) {
    needForge(corral);
    const { rows, last } = await selected(args, corral), repo = rows[0].repo;
    await module.exports.check({ ...last, repo, fresh: 'yes' }, corral);
    const mine = new Set(rows.filter((x) => x.at).map(copyId)), now = async () => (await corral.storage.get('selection')).rows.filter((x) => x.at && mine.has(copyId(x)));
    // what no pipeline reads is searched now in the code of its repository: an older search does not decide
    let current = await now(), code = null;
    const keys = [...new Set(current.filter((x) => x.toSearch).map((x) => x.key))];
    if (corral.code?.usage && keys.length) { code = (await search(corral, { [repo]: keys })).code; await module.exports.check({ ...last, repo }, corral); current = await now(); }
    const place = (x) => (code && x.toSearch ? placeOf(code, repo, x.key) || { facet: 'unknown' } : null);
    const safe = current.filter((x) => x.removable && (!place(x) || place(x).facet === 'none')), doubt = current.filter((x) => x.deletable && !safe.includes(x));
    const reason = (x) => (place(x)?.where ? `used in ${place(x).where}` : place(x)?.facet === 'unknown' ? 'its code could not be searched' : x.detail || LABEL[x.state]);
    const line = (x) => `${x.key} (${x.at.environment || x.at.level}): ${reason(x)}`;
    let all = safe;
    if (doubt.length) {
      if (await corral.confirm(`${doubt.length} selected ${doubt.length === 1 ? 'copy has a reason' : 'copies have a reason'} to stay on the forge. Delete ${doubt.length === 1 ? 'it' : 'them'} too?`, `${doubt.slice(0, 25).map(line).join('\n')}${doubt.length > 25 ? '\n…' : ''}${safe.length ? `\n\nWithout ${doubt.length === 1 ? 'it' : 'them'}, ${safe.length} other${safe.length === 1 ? '' : 's'} can go.` : ''}`)) all = [...safe, ...doubt];
      else await corral.out(`Kept: ${doubt.slice(0, 8).map(line).join('; ')}${doubt.length > 8 ? '…' : ''}`, 'warn');
    }
    // a line per key stands for all its copies: only a key with nothing to delete is worth a word
    const touched = new Set([...safe, ...doubt].map((x) => x.key)), left = [...new Map(rows.filter((x) => !touched.has(x.key)).map((x) => [x.key, x])).values()];
    const whole = (await corral.storage.get('selection')).rows.every((x) => x.complete);
    if (left.length) await corral.out(`Nothing to delete for ${left.slice(0, 8).map((x) => `${x.key} (${whole ? (x.state === 'elsewhere' ? 'still in service: publish it at its place first' : LABEL[x.state]) : 'the forge was not read completely'})`).join(', ')}${left.length > 8 ? '…' : ''}`, 'warn');
    const entries = unique(all.map((x) => ({ repo, key: x.key, level: x.at.level, environment: x.at.environment || '', kind: x.at.kind })), (x) => JSON.stringify(x));
    if (!entries.length) return module.exports.check({ ...last, repo, said: 'nothing was deleted' }, corral);
    return after(corral, repo, await erase(corral, entries));
  },

  async 'publish-selected'(args, corral) {
    needForge(corral);
    const { rows, last } = await selected(args, corral);
    const eligible = rows.filter(x => x.publishable);
    await reportSkipped(corral, rows.length, eligible.length);
    const groups = new Map();
    for (const x of eligible) {
      const id = JSON.stringify([x.repo, x.env]);
      if (!groups.has(id)) groups.set(id, new Set());
      groups.get(id).add(x.key);
    }
    for (const [id, keys] of groups) {
      const [repo, env] = JSON.parse(id);
      try {
        const r = await corral.forge.publish(repo, env, [...keys], 'Publish selected rows of Vault and forge');
        await corral.out(`${repo} · ${env}: ${r.sent?.length || 0}/${keys.size} sent; ${r.failed?.length || 0} failed, ${r.empty?.length || 0} empty`, r.sent?.length === keys.size ? 'ok' : 'warn');
        for (const f of r.failed || []) await corral.out(`${f.key}: ${f.why}`, 'bad');
      } catch (e) { await corral.out(`${repo} · ${env}: ${e.message}`, 'bad'); }
    }
    return module.exports.check({ ...last, fresh: 'again' }, corral);
  },

  async 'fill-selected'(args, corral) {
    needForge(corral);
    const { rows, last } = await selected(args, corral);
    const eligible = unique(rows.filter(x => x.fillable), x => JSON.stringify([x.scope, x.key, x.env]));
    await reportSkipped(corral, rows.length, eligible.length);
    if (eligible.length > 500) throw Error('Select at most 500 entries per operation (Corral API limit).');
    const entries = [], remote = new Map();
    for (const x of eligible) {
      let value = '';
      if (x.state === 'novault' && x.at?.kind === 'variable') {
        try {
          if (!remote.has(x.repo)) remote.set(x.repo, await corral.forge.keys(x.repo));
          const found = remote.get(x.repo).keys?.find(k => k.key === x.key && k.kind === 'variable' && k.level === x.at.level && (k.environment || '') === (x.at.environment || ''));
          if (!found || typeof found.value !== 'string') { await corral.out(`${x.repo} · ${x.key}: variable unavailable, skipped.`, 'warn'); continue; }
          value = found.value;
        } catch { await corral.out(`${x.repo} · ${x.key}: forge unavailable, skipped.`, 'warn'); continue; }
      }
      entries.push({ scope: x.scope || x.repo, key: x.key, env: x.env, secret: x.kind === 'secret', value });
    }
    if (entries.length) {
      const r = await corral.vault.fill(entries);
      await corral.out(`${r.set?.length || 0} written, ${r.pending?.length || 0} declared, ${r.kept?.length || 0} kept.`, 'ok');
    }
    return module.exports.check({ ...last, fresh: 'again' }, corral);
  },
};

// each command starts from the environments of this vault
for (const [name, run] of Object.entries(module.exports)) {
  if (run?.constructor?.name !== 'AsyncFunction' || ['published', 'workflowsOf', 'environmentsOf'].includes(name)) continue;
  module.exports[name] = async (args, corral) => { setEnvironments(await corral.vault.environments?.()); return run(args, corral); };
}
