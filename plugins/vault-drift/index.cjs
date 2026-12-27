'use strict';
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
 *               it. The place is given (Corral searches the code of every clone); a candidate of the cleaning only when
 *               it was found nowhere, in no clone, and the vault keeps its value
 *   extra       on the forge, unknown to the vault and to the workflows
 *   Every key of the repository on the forge has a line: none is left out without a word.
 *   stale       published more than DRIFT_STALE_DAYS days ago (default 180)
 *
 * Beside each key, its state in the vault for that environment: filled, empty (declared, no value yet) or absent.
 * The cleaning deletes selected removable candidates (Corral asks first, naming each key), publishes
 * selected keys at their planned locations, fills the vault from the table, and copies into the vault a key only
 * the forge holds (a variable with its value; a secret typed again, a forge never gives it back). Never the organization level.
 * Names and dates only: a secret cannot be read back from a forge, and the plugin never sees a value of the vault.
 */
const ENVS = ['staging', 'prod'];
const ENV_OF = { staging: 'staging', prod: 'production' };
const DAY = 86400000;
const refId = (level, environment, key, kind) => JSON.stringify([level, environment || '', key, kind]);
const rowId = x => encodeURIComponent(JSON.stringify([x.repo, x.env, x.level, x.key, x.kind, x.state, x.at?.level, x.at?.environment, x.at?.kind, x.updated || '']));
const safeRemove = x => ['extra', 'duplicate', 'unused', 'unread'].includes(x.state) && !x.relevant && x.at && ['repository', 'environment', 'dependabot'].includes(x.at.level);
const publishable = x => ['missing', 'elsewhere', 'different'].includes(x.state) && x.env && x.vault === 'filled';
const fillable = x => x.env && x.vault !== 'filled';
const unique = (rows, key) => [...new Map(rows.map(x => [key(x), x])).values()];
async function selected(args, corral) {
  const ids = new Set(String(args.ids || '').split(',').filter(Boolean));
  if (!ids.size) throw Error('Select at least one row first.');
  const snapshot = await corral.storage.get('selection');
  const rows = (snapshot?.rows || []).filter(r => ids.has(r.id));
  if (rows.length !== ids.size) throw Error('The selection is out of date. Read again and select the rows.');
  return { rows, last: snapshot.last };
}
async function reportSkipped(corral, total, eligible) {
  if (total > eligible) await corral.out(`${total - eligible} selected row(s) not eligible for this action (kept).`, 'warn');
}


const needForge = (corral) => { if (!corral.forge) throw new Error('This plugin needs a newer Corral (the forge API, permission forge): update Corral.'); };

const HOW = { read: 'read by the code', computed: 'read under a computed name', named: 'named in the code', config: 'in a settings file', test: 'in the tests only', docs: 'in the documents only' };
/** Where one key is used, from what Corral found in the code of the clones: { text, tone, facet, where, elsewhere }. */
function placeOf(code, repo, key) {
  if (!code) return null;
  const hits = code.usage[key] || [];
  const best = hits.find(h => h.repo === repo) || hits.find(h => ['read', 'computed', 'named'].includes(h.how));
  if (!best) return code.searched.includes(repo) ? { text: 'not found', tone: '', facet: 'none' } : { text: 'not searched', tone: 'warn', facet: 'unknown' };
  const where = `${best.repo === repo ? '' : best.repo + ' · '}${best.file}:${best.line}`;
  return { text: `${where} (${HOW[best.how]})`, how: HOW[best.how], tone: ['read', 'computed', 'named'].includes(best.how) ? 'ok' : 'info', facet: ['read', 'computed', 'named'].includes(best.how) ? 'code' : 'mention', where, own: best.repo === repo };
}

/**
 * For a Corral without the search in the code (corral.code). The keys the files of the project name outside its pipelines: { KEY: file }, the first file that names it. These are
 * the files that say what the code needs, not the whole source.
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
async function published(corral, repo) {
  const r = await corral.forge.keys(repo);
  const found = {};
  for (const x of r.keys || []) found[refId(x.level, x.environment, x.key, x.kind)] = { level: x.level, environment: x.environment || '', key: x.key, kind: x.kind, updated: x.updated || '', value: x.kind === 'variable' ? x.value : undefined };
  return { found, problems: r.problems || [], label: r.label || 'the forge', kind: r.kind };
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
  const names = new Set();
  let sure = kind !== 'gitlab' && texts.some(x => String(x).trim());
  for (const text of texts) {
    // comments left out: a name in a comment is not read
    const code = String(text).split(/\r?\n/).filter(l => !/^\s*#/.test(l)).join('\n');
    for (const m of code.matchAll(/\b(secrets|vars)(?:\.([A-Za-z_]\w*)|\[\s*'([A-Za-z_]\w*)'\s*\]|\[format\('+([A-Za-z_]\w*?)__\{0\}'+)/g)) {
      const name = m[2] || m[3] || m[4];
      for (const n of [name, name.replace(/__(STAGING|PRODUCTION)$/, '')]) names.add((m[1] === 'secrets' ? 'secret:' : 'variable:') + n);
    }
    if (/^\s*secrets:\s*inherit\b/m.test(code) || /toJSON\(\s*(?:secrets|vars)\s*\)/i.test(code) || /\b(?:secrets|vars)\[(?!\s*'|format\('+[A-Za-z_]\w*?__\{0\}')/.test(code)) sure = false;
  }
  return { names, sure };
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
    for (const m of String(text).matchAll(/\b(?:secrets|vars)(?:\.[A-Z]\w*?__(STAGING|PRODUCTION)\b|\[format\('+\w+__\{0\}'+,([^\]]*)\])/g)) for (const e of m[1] ? [m[1]] : [...m[2].matchAll(/(?:&&|\|\|)\s*'+([A-Z0-9_]+)'/g)].map(q => q[1])) used.add(e.toLowerCase());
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
  const byRef = new Map(Object.values(found).map(f => [refId(f.level, f.environment, f.key, f.kind), f]));
  const at = (level, env, key, kind) => byRef.get(refId(level, env, key, kind));
  const where = (level, env) => (level === 'environment' ? `environment ${env}` : level);
  const push = (row) => { const old = row.updated ? age(row.updated) : null; const stale = old !== null && old > staleDays; rows.push({ ...row, repo, slug, age: old, stale, url: settings }); };
  for (const env of ENVS) {
    const plan = plans[env];
    if (!plan) continue;
    for (const e of plan.entries) {
      const level = e.level === 'environment' ? 'environment' : 'repository';
      const target = level === 'environment' ? e.environment : '';
      const kind = e.secret ? 'secret' : 'variable';
      const id = refId(level, target, e.key, kind);
      if (seen.has(id)) continue;
      seen.add(id);
      const here = at(level, target, e.key, kind);
      const org = level === 'repository' && at('organization', '', e.key, kind);
      const other = level === 'environment' ? at('repository', '', e.key, kind) : ENVS.map((x) => at('environment', ENV_OF[x], e.key, kind)).find(Boolean);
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
  for (const env of ENVS) for (const e of plans[env]?.entries || []) (planned[JSON.stringify([e.key, e.secret ? 'secret' : 'variable'])] ||= []).push({ env, level: e.level === 'environment' ? 'environment' : 'repository', environment: e.level === 'environment' ? e.environment : '', dependabot: !!e.dependabot });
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
        detail = `the environment${envs.length > 1 ? 's' : ''} ${envs.join(', ')} override${envs.length > 1 ? '' : 's'} it; the vault puts it nowhere at the repository level, so no job reads this copy`;
      } else if (f.level === 'environment') detail = `overrides the repository value in ${f.environment} (the vault puts it at the repository level): the two may differ`;
      else detail = 'the vault does not send it to Dependabot';
      push({ key: f.key, env: '', kind: f.kind, level: where(f.level, f.environment), state: 'duplicate', relevant: false, detail, updated: f.updated, at });
      continue;
    }
    const line = { key: f.key, env: '', kind: f.kind, level: where(f.level, f.environment), updated: f.updated, at };
    if (reads?.names.has(`${f.kind}:${f.key}`) && f.level !== 'dependabot') { push({ ...line, state: 'pipeline', relevant: true, detail: 'not kept in the vault' }); continue; }
    const file = named.get(f.key);
    if (known.has(f.key) || file) {
      const other = f.kind === 'secret' ? 'variable' : 'secret';
      const detail = reads?.names.has(`${other}:${f.key}`) ? `the workflows read it as a ${other}`
        : f.level === 'dependabot' ? 'dependabot.yml does not name it'
        : reads && !reads.sure ? 'this pipeline may read it without naming it' : file ? `named in ${file}` : 'the code may use it';
      push({ ...line, state: 'unread', relevant: true, detail });
      continue;
    }
    push({ ...line, state: 'extra' });
  }
  return rows;
}

const LABEL = { published: 'published', missing: 'missing on the forge', elsewhere: 'not at its level', different: 'different value', novault: 'not in the vault', duplicate: 'duplicate', unused: 'unused environment', pipeline: 'read by the pipeline', unread: 'not read by the pipelines', extra: 'extra on the forge' };
const TONE = { published: 'ok', missing: 'bad', elsewhere: 'warn', different: 'warn', novault: 'bad', duplicate: 'warn', unused: 'warn', pipeline: 'ok', unread: 'info', extra: 'info' };

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch((e) => ({ error: e.message })); } }));
  return out;
}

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
    state: { text: LABEL[x.state], tone, sub: [x.code?.own && x.state === 'unread' ? x.detail.replace(`named in ${x.code.where}`, '').replace(/^; /, '') : x.detail, date].filter(Boolean).join(' · ') },
    vault: x.vault ? { text: VAULT[x.vault], tone: x.vault === 'filled' ? 'ok' : 'bad' } : '',
    ...(code ? { code: x.code.where ? { text: x.code.where, tone: x.code.tone, sub: x.code.how } : { text: x.code.text, tone: x.code.tone } } : {}),
  };
}
const rowTone = (x) => (x.state === 'duplicate' && x.relevant ? 'info' : x.state === 'published' && (x.stale || x.vault === 'empty') ? 'warn' : TONE[x.state]);

const RANK = { filled: 0, empty: 1, absent: 2 };
const VAULT = { filled: 'filled', empty: 'empty (no value)', absent: 'absent' };

module.exports = {
  drift, published, vaultState, placeOf, workflowsOf, environmentsOf, readsOf,

  /** The table: every repository of the fleet on its forge (or the one given). */
  async check({ repo } = {}, corral) {
    needForge(corral);
    const staleDays = Number(await corral.env('DRIFT_STALE_DAYS')) || 180;
    await corral.storage.set('last', { repo: repo || '' });
    const fleet = (await corral.fleet()).filter((r) => r.cloned && r.enabled !== false && (!repo || r.name === repo));
    const inventory = await corral.vault.inventory();
    const shared = new Set((inventory.find((s) => s.scope === 'shared')?.keys || []).map((k) => k.key));
    await corral.out(`Reading the forge for ${fleet.length} repositories…`, 'dim');
    const read = await pool(fleet, 1, async (r) => {
      const info = await corral.forge.info(r.name).catch((e) => ({ error: e.message }));
      if (info.error) return { repo: r.name, skipped: info.error };
      const slug = `${info.org}/${info.repo}`;
      const plans = {};
      for (const env of ENVS) {
        plans[env] = await corral.vault.targets(r.name, env).catch(() => null);
        if (info.kind === 'github' && plans[env]) plans[env].entries = (plans[env].entries || []).filter(e => e.referenced !== false);
      }
      const [{ found, problems }, texts] = await Promise.all([published(corral, r.name), workflowsOf(corral, r.dir).catch(() => [])]);
      const inVault = new Set([...shared, ...(inventory.find((s) => s.scope === r.name)?.keys || []).map((k) => k.key)]);
      return { r, info, slug, plans, found, problems, texts, inVault };
    });
    // where the code uses these keys: one search per clone, for every key at once
    const wanted = [...new Set(read.flatMap(x => [...Object.values(x.found || {}).map(f => f.key), ...ENVS.flatMap(e => [...(x.plans?.[e]?.entries || []), ...(x.plans?.[e]?.missing || [])].map(k => k.key))]))];
    let code = null;
    if (corral.code?.usage && wanted.length) { await corral.out(`Searching ${wanted.length} keys in the code of the clones…`, 'dim'); code = await corral.code.usage(wanted).catch(() => null); }
    // "found nowhere" is only said of a fleet that was searched whole
    const whole = !!code && !code.failed.length && (await corral.fleet()).every(r => r.enabled === false || (r.cloned && code.searched.includes(r.name)));
    const results = await pool(read, 1, async (x) => {
      if (!x.r) return x;
      const { r, info, slug, plans, found, problems, texts, inVault } = x;
      const named = code ? new Map(wanted.map(k => [k, placeOf(code, r.name, k)]).filter(([, p]) => p.own).map(([k, p]) => [k, p.where])) : await namedIn(corral, r.dir);
      return { repo: r.name, slug, forge: info.label, complete: ENVS.every(e => plans[e]) && !problems.length, rows: drift({ repo: r.name, slug, plans, found, inVault, used: await environmentsOf(corral, r.dir, texts).catch(() => null), reads: readsOf(texts, info.kind), named, settings: info.settings, staleDays }), problems };
    });
    const all = results.flatMap((x) => (x.rows || []).map(r => ({ ...r, complete: x.complete })));
    // variables: their value on the forge against the vault, compared by Corral (no value comes back)
    const compares = all.filter((x) => x.compare);
    if (compares.length) {
      const states = await corral.vault.compare(compares.map((x) => x.compare)).catch(() => []);
      compares.forEach((x, i) => { if (states[i]?.state === 'different') x.state = 'different'; });
    }
    for (const x of all) delete x.compare;
    for (const x of all) {
      // a copy outside the plan: the environment it stands in, or the best state over the environments at the repository level
      const envs = x.env ? [x.env] : x.state === 'unread' ? (x.at?.environment ? ENVS.filter(e => ENV_OF[e] === x.at.environment) : ENVS) : [];
      const v = envs.map(e => vaultState(inventory, x.repo, x.key, e)).sort((a, b) => RANK[a.state] - RANK[b.state])[0] || null;
      // a secret cannot be read back from a forge: the only copy of a value is never a candidate of the bulk cleaning
      x.code = placeOf(code, x.repo, x.key);
      if (x.state === 'unread' && x.code?.facet === 'none' && x.detail === 'the code may use it') {
        const at = code.computed?.[x.repo]?.[0];
        x.detail = at ? `not found in the code, which also reads names it builds (${at.file}:${at.line})` : whole ? 'not found in the code of any clone' : 'not found in the code; some repositories are not cloned';
        if (whole && !at && v?.state === 'filled') x.relevant = false;
      }
      if (x.state === 'unread' && v?.state !== 'filled') x.detail += '; its value is not in the vault, the forge has the only copy';
      x.vault = v?.state || '';
      x.scope = v?.scope || x.repo;
    }
    // a Corral that fits the tables in the window: five columns of two lines, the repository as a heading
    const compact = !!corral.version;
    // by key, so that the environments of one key stand together
    if (compact) all.sort((a, b) => fleet.findIndex(r => r.name === a.repo) - fleet.findIndex(r => r.name === b.repo) || a.key.localeCompare(b.key) || String(a.level).localeCompare(String(b.level)));
    const rows = all.map((x) => {
      const actions = [];
      const onForge = x.complete && x.state === 'novault' && x.onGithub && x.env && x.at;
      if (onForge)
        actions.push(x.at.kind === 'variable'
          ? { label: 'Copy to the vault', icon: 'download', command: 'import', args: { repo: x.repo, scope: x.scope, key: x.key, env: x.env, level: x.at.level, environment: x.at.environment || '' },
            confirm: `${x.key}: the value of the forge (${x.level}) written into the vault for ${x.env} (${x.scope}) by Corral` }
          : { label: 'Copy to the vault', icon: 'download', command: 'import', args: { repo: x.repo, scope: x.scope, key: x.key, env: x.env, level: x.at.level, environment: x.at.environment || '', secret: '1' },
            confirm: `${x.key}: a forge never gives back the value of a secret. Paste it to keep it in the vault (${x.scope} · ${x.env}); empty, the key is declared there, to fill.`,
            fields: [{ id: 'value', label: `${x.key} (${x.env})`, type: 'password', placeholder: 'empty: declared in the vault, to fill' }] });
      if (x.complete && x.env && x.vault !== 'filled' && !onForge)
        actions.push({ label: 'Fill', icon: 'edit', command: 'fill', args: { repo: x.repo, scope: x.scope, key: x.key, env: x.env, secret: x.kind === 'secret' ? '1' : '' },
          confirm: `${x.key} · ${x.scope} · ${x.env}: written into the vault by Corral`, fields: [{ id: 'value', label: `${x.key} (${x.env})`, type: x.kind === 'secret' ? 'password' : 'text' }] });
      if (x.complete && ['missing', 'elsewhere', 'different'].includes(x.state) && x.env && x.vault === 'filled')
        actions.push({ label: 'Publish', icon: 'upload', command: 'publish', args: { repo: x.repo, env: x.env, key: x.key } });
      if (x.complete && x.at && ['extra', 'elsewhere', 'novault', 'duplicate', 'unused', 'unread'].includes(x.state) && x.at.level !== 'organization')
        actions.push({ label: 'Delete from the forge', icon: 'trash', command: 'remove', ...(x.state === 'unread' ? { confirm: `${x.key}: no pipeline reads it, ${x.code?.where ? `but it is used in ${x.code.where}` : 'but the code or a service may rely on it'}. Delete this copy from the forge all the same?` } : {}), args: { repo: x.repo, key: x.key, level: x.at.level, environment: x.at.environment || '', kind: x.at.kind } });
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
    const records = unique(all.map(x => ({ id: rowId(x), repo: x.repo, key: x.key, env: x.env, scope: x.scope, kind: x.kind, at: x.at, state: x.state, vault: x.vault, removable: !!(x.complete && safeRemove(x)), publishable: !!(x.complete && publishable(x)), fillable: !!(x.complete && fillable(x)) })), x => x.id);
    await corral.storage.set('selection', { last: { repo: repo || '' }, rows: records });
    const count = (s) => all.filter((x) => x.state === s).length;
    const skipped = results.filter((x) => x.skipped || x.error).map((x) => `${x.repo}: ${x.skipped || x.error}`);
    const problems = results.flatMap((x) => [...(x.problems || []).map((p) => `${x.repo}: ${p}`), ...(x.rows && !x.complete ? [`${x.repo}: incomplete scan, changes disabled`] : [])]);
    return {
      view: {
        kind: 'table', title: 'Vault and forge', icon: 'lock', select: true, selectionScope: 'visible',
        notes: [`${fleet.length} ${fleet.length === 1 ? 'repository' : 'repositories'}`, [[count('missing'), 'missing'], [count('novault'), 'not in the vault'], [count('different'), 'different'], [count('elsewhere'), 'elsewhere'], [all.filter((x) => x.state === 'duplicate' && !x.relevant).length, 'duplicate'], [count('unused'), 'in an unused environment'], [count('unread'), 'not read by the pipelines'], [count('extra'), 'extra'], [all.filter((x) => x.vault === 'empty').length, 'empty in the vault'], [all.filter((x) => x.stale).length, `older than ${staleDays} days`]].filter(([n]) => n).map(([n, what]) => `${n} ${what}`).join(', ') || 'everything is in place'],
        filters: [
          { id: 'state', label: 'State', options: Object.keys(LABEL).map((k) => ({ value: k, label: LABEL[k] })).concat([{ value: 'stale', label: `older than ${staleDays} days` }, { value: 'vault-empty', label: 'empty in the vault' }, { value: 'vault-absent', label: 'absent from the vault' }]) },
          { id: 'repo', label: 'Repository', options: [...new Set(all.map((x) => x.repo))].sort().map((x) => ({ value: x, label: x })) },
          { id: 'kind', label: 'Kind', options: ['secret', 'variable'].map(x => ({ value: x, label: x })) },
          { id: 'level', label: 'Level', options: [...new Set(all.map(x => x.level).filter(Boolean))].sort().map(x => ({ value: x, label: x })) },
          ...(code ? [{ id: 'code', label: 'In the code', options: [{ value: 'code', label: 'used by the code' }, { value: 'mention', label: 'settings, tests or documents only' }, { value: 'none', label: 'not found' }] }] : []),
          { id: 'env', label: 'Vault environment', options: [...ENVS, 'none'].map(x => ({ value: x, label: x })) },
        ],
        ...(compact ? { group: 'repo' } : {}),
        columns: compact ? [{ id: 'key', label: 'Key', width: 26 }, { id: 'level', label: 'Where', width: 14 }, { id: 'state', label: 'Forge', state: true, width: 25 }, { id: 'vault', label: 'Vault', width: 11 }, ...(code ? [{ id: 'code', label: 'In the code', width: 24 }] : [])] : [{ id: 'key', label: 'Key', mono: true }, { id: 'repo', label: 'Repository' }, { id: 'env', label: 'Env' }, { id: 'level', label: 'Level' }, { id: 'state', label: 'Forge', state: true }, { id: 'vault', label: 'Vault', state: true }, ...(code ? [{ id: 'code', label: 'In the code', state: true }] : []), { id: 'kind', label: 'Kind' }, { id: 'updated', label: 'Published' }],
        rows,
        problems: [...skipped, ...problems].slice(0, 8),
        empty: 'Nothing to compare: no cloned repository of the fleet.',
        actions: [
          { label: 'Read again', icon: 'refresh', command: 'check', args: repo ? { repo } : {} },
          { label: 'Delete selected candidates', icon: 'trash', kind: 'danger', command: 'cleanup', selection: true, title: 'Only selected removable extras, duplicates, unused environments and keys found nowhere in the code; keys the code uses, organization or incomplete scans are kept.' },
          { label: 'Publish selection', icon: 'upload', command: 'publish-selected', selection: true, title: 'Publish selected filled keys needing publication, grouped by repository and environment.' },
          { label: 'Copy / declare selection', icon: 'download', command: 'fill-selected', selection: true, title: 'Copy selected variable values when available; declare secrets to fill without replacing a value.' },
        ],
        foot: 'Filter the table, then tick individual rows or the header checkbox. Bulk operations affect selected eligible rows only. GitHub, GitLab, Gitea or Forgejo, through Corral. Secrets cannot be read back from a forge: they are compared by name and date; variables are compared with the vault by Corral, without any value reaching the plugin. Duplicate: a second copy of a key the vault puts elsewhere (an environment copy overrides the repository one, the repository one overrides the organization); one that no job reads can go. Unused environment: no workflow of the repository runs in it. Not read by the pipelines: no workflow names it, but the code may use it. In the code: where it is used, searched in every clone (git grep, any language); the cleaning takes such a key only when it was found nowhere and the vault keeps its value. Read by the pipeline: set on the forge itself (the runners of Corral, for example), kept. Delete asks Corral first and never touches the organization level.',
      },
    };
  },

  /** Publish of Corral (its review first) for one repository and one environment, for one key when given. */
  async publish({ repo, env, key = '' }, corral) {
    if (!repo || !ENVS.includes(env)) throw new Error('A repository and an environment (staging or prod).');
    if (key && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`${key}: not a key name`);
    await corral.run(`vault publish --repo ${repo} --env ${env}${key ? ` --only ${key}` : ''}`);
    return module.exports.check(await corral.storage.get('last') || {}, corral);
  },

  /**
   * A key the workflows read and only the forge holds, brought into the vault: a variable with its value read on the
   * forge (by Corral, at the level it was found), a secret with the value typed (a forge never gives it back) or
   * declared to fill. Corral asks before writing; what the vault already holds is kept.
   */
  async import({ repo, scope, key, env, level = 'repository', environment = '', secret = '', value = '' }, corral) {
    needForge(corral);
    if (!key || !ENVS.includes(env)) throw new Error('A key and an environment (staging or prod).');
    if (level === 'environment' && environment !== ENV_OF[env]) throw new Error(`${key}: the value of ${environment} does not go into ${env}`);
    let v = String(value).trim();
    if (secret !== '1') {
      const found = (await corral.forge.keys(repo)).keys?.find((x) => x.key === key && x.kind === 'variable' && x.level === level && (x.environment || '') === environment);
      if (!found) throw new Error(`${key}: no longer on the forge at the ${level}${environment ? ` ${environment}` : ''} level`);
      v = String(found.value ?? '');
    }
    const r = await corral.vault.fill([{ scope: scope || repo, key, env, value: v, secret: secret === '1' }]);
    await corral.out(`${key} · ${env}: ${r.set?.length ? 'copied into the vault' : r.pending?.length ? 'declared in the vault, still empty' : 'already in the vault (kept)'}`, 'ok');
    return module.exports.check(await corral.storage.get('last') || {}, corral);
  },

  /** One value written into the vault by Corral (which asks first); empty: declared, to fill later. */
  async fill({ repo, scope, key, env, value = '', secret = '' }, corral) {
    if (!key || !ENVS.includes(env)) throw new Error('A key and an environment (staging or prod).');
    const r = await corral.vault.fill([{ scope: scope || repo, key, env, value: String(value).trim(), secret: secret === '1' }]);
    await corral.out(`${key} · ${env}: ${r.set?.length ? 'written to the vault' : r.pending?.length ? 'declared, still empty' : 'already in the vault (kept)'}`, 'ok');
    return module.exports.check(await corral.storage.get('last') || {}, corral);
  },

  /** Deletes one secret or variable from the forge (Corral asks first; never at the organization level). */
  async remove({ repo, key, level, environment = '', kind }, corral) {
    needForge(corral);
    if (!repo || !key || !level) throw new Error('A repository, a key and a level.');
    const r = await corral.forge.remove([{ repo, key, level, environment, kind }]);
    for (const f of r.failed || []) await corral.out(`${repo} ${key}: not deleted (${f.why})`, 'bad');
    if (r.removed?.length) await corral.out(`${repo} ${key}: deleted from the forge (${level}${environment ? ` ${environment}` : ''})`, 'ok');
    return module.exports.check(await corral.storage.get('last') || {}, corral);
  },

  /** One reviewed batch from the selection, with a fresh eligibility check. */
  async cleanup(args, corral) {
    needForge(corral);
    const { rows, last } = await selected(args, corral);
    const wanted = new Set(rows.filter(x => x.removable).map(x => x.id));
    await module.exports.check(last, corral);
    const current = (await corral.storage.get('selection')).rows;
    const eligible = current.filter(x => wanted.has(x.id) && x.removable);
    await reportSkipped(corral, rows.length, eligible.length);
    const entries = unique(eligible.map(x => ({ repo: x.repo, key: x.key, ...x.at })), x => JSON.stringify([x.repo, x.key, x.level, x.environment, x.kind]));
    if (!entries.length) return module.exports.check(last, corral);
    if (entries.length > 200) throw Error('Select at most 200 removable entries per operation (Corral API limit).');
    const r = await corral.forge.remove(entries);
    for (const f of r.failed || []) await corral.out(`${f.repo} ${f.key}: not deleted (${f.why})`, 'bad');
    await corral.out(`${r.removed?.length || 0} of ${entries.length} deleted from the forge`, r.removed?.length === entries.length ? 'ok' : 'warn');
    return module.exports.check(last, corral);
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
    return module.exports.check(last, corral);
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
    return module.exports.check(last, corral);
  },
};
