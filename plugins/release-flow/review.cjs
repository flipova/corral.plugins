'use strict';
/**
 * The review of a release: for each repository about to be released, the variables and secrets its environment needs
 * (from the vault template, and from what its workflows read), whether the vault holds a value there, and whether
 * the forge has it where the pipeline reads it. Names and states only: no value ever reaches the plugin (a value typed in
 * the review goes straight to the vault through Corral, which asks before writing).
 *
 *   vault   set · to fill (declared, no value) · missing (not in the vault)
 *   github  published · missing (the pipeline will not see it) · not read by the pipeline · unknown (the forge unreadable)
 *
 * A line blocks unless it is optional (its note says so): the review says so, and the release can still go on.
 */
const path = require('path');

const TEMPLATE = 'corral.vault-template.json';
const STRIPE_CATALOG = path.join('supabase', 'stripe', 'catalog.csv');

const DEFAULT = [{ id: 'dev', forge: '' }, { id: 'staging', forge: 'staging' }, { id: 'prod', forge: 'production' }];
/** The environments of the vault: those of Corral (CORRAL_ENVIRONMENTS). */
const environmentsOf = async (corral) => (await corral.vault.environments?.()) || DEFAULT;

/** The deployment environment of a channel, from the `environments:` map of ci/ci.yml (default latest → production). */
function environmentOf(channel, ciYaml = '', known = DEFAULT) {
  const block = /^environments:\s*\n((?:[ \t]+[a-z]+:\s*[A-Za-z0-9_-]+\s*\n?)+)/m.exec(ciYaml)?.[1] || '';
  const map = Object.fromEntries([...block.matchAll(/([a-z]+):\s*([A-Za-z0-9_-]+)/g)].map((m) => [m[1], m[2]]));
  const github = map[channel] || (channel === 'latest' ? 'production' : 'staging');
  // a name the vault does not know (CORRAL_ENVIRONMENTS): the vault of the same name is asked, never the one of dev
  return { github, vault: known.find((e) => e.forge === github)?.id || github };
}

const optional = (note = '') => /(^|\W)optional\b|facultati/i.test(note);

/** The state of one key of the vault in one environment, from the inventory (names only). */
function vaultState(inventory, scopes, key, env) {
  for (const scope of scopes) {
    const k = inventory.find((s) => s.scope === scope)?.keys?.find((x) => x.key === key);
    if (k?.envs?.includes(env)) return { state: 'set', scope };
    if (k?.pending?.includes(env)) return { state: 'to_fill', scope };
  }
  return { state: 'missing', scope: scopes[0] };
}

/**
 * The lines of the review of one repository: [{ key, kind, scope, vault, github, optional, blocking, note, url, why }].
 * `targets` is what Corral would publish (corral.vault.targets): its entries (in the vault, read by the pipeline) and
 * its missing (read by the pipeline, absent from the vault). `found` is what the forge holds ('environment:<env>:KEY',
 * 'repository::KEY', 'organization::KEY'), or null when the forge could not be read.
 */
function reviewRows({ repo, env, githubEnv, template, inventory, targets, found }) {
  const rows = new Map();
  const add = (key, info) => rows.set(key, { ...(rows.get(key) || {}), ...info, key });
  for (const [key, e] of Object.entries(template?.repos?.[repo] || {}))
    if (!e.envs?.length || e.envs.includes(env)) add(key, { kind: e.secret ? 'secret' : 'variable', note: e.note || '', url: e.url || '', why: 'template' });
  for (const e of targets?.entries || []) {
    const t = template?.shared?.[e.key] || template?.repos?.[repo]?.[e.key];
    add(e.key, { kind: e.secret ? 'secret' : 'variable', level: e.level, environment: e.environment, note: rows.get(e.key)?.note || t?.note || '', url: rows.get(e.key)?.url || t?.url || '', why: rows.has(e.key) ? 'template, pipeline' : 'pipeline' });
  }
  for (const m of targets?.missing || []) {
    const t = template?.shared?.[m.key] || template?.repos?.[repo]?.[m.key];
    add(m.key, { kind: m.kind || (t?.secret ? 'secret' : 'variable'), level: 'pipeline', note: t?.note || rows.get(m.key)?.note || '', url: t?.url || rows.get(m.key)?.url || '', why: 'pipeline' });
  }
  return [...rows.values()].map((r) => {
    const v = vaultState(inventory || [], template?.shared?.[r.key] && !template?.repos?.[repo]?.[r.key] ? ['shared', repo] : [repo, 'shared'], r.key, env);
    const read = r.why.includes('pipeline');
    let github = 'not_read';
    if (read) {
      if (!found) github = 'unknown';
      else github = found[`environment:${githubEnv}:${r.key}`] || found[`repository::${r.key}`] || found[`organization::${r.key}`] ? 'published' : 'missing';
    }
    const opt = optional(r.note);
    return { ...r, scope: v.scope, vault: v.state, github, optional: opt, blocking: !opt && (v.state !== 'set' || github === 'missing') };
  }).sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.key.localeCompare(b.key));
}

/** The names the forge holds for one repository and one environment (secrets and variables, read by Corral), or null if unreadable. */
async function published(corral, repo, githubEnv) {
  if (!corral.forge) return null;
  const r = await corral.forge.keys(repo);
  if (!r?.keys || (r.problems?.length && !r.keys.length)) return null;
  const found = {};
  for (const x of r.keys) if (x.level !== 'environment' || x.environment === githubEnv) found[`${x.level === 'dependabot' ? 'dependabot' : x.level}:${x.level === 'environment' ? githubEnv : ''}:${x.key}`] = true;
  return { slug: repo, label: r.label, found };
}

/** The vault template of the workspace (the starter folder holds it beside repos.txt), or an empty one. */
async function readTemplate(corral) {
  const top = await corral.list('.').catch(() => []);
  const dirs = top.includes('repos.txt') ? ['.'] : [];
  for (const name of top) if (!dirs.length && (await corral.list(name).catch(() => [])).includes('repos.txt')) dirs.push(name);
  for (const dir of dirs) {
    const text = await corral.readFile(dir === '.' ? TEMPLATE : `${dir}/${TEMPLATE}`).catch(() => null);
    if (text) try { const t = JSON.parse(text); return { shared: t.shared || {}, repos: t.repos || {} }; } catch { /* unreadable: empty */ }
  }
  return { shared: {}, repos: {} };
}

/** The Stripe catalogue of a repository (supabase/stripe/catalog.csv, one price per line), summed up, or null. */
async function stripeOf(corral, dir) {
  const text = await corral.readFile(path.join(dir, STRIPE_CATALOG)).catch(() => null);
  if (text == null) return null;
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
  const head = (lines.shift() || '').toLowerCase();
  const sep = (head.match(/;/g) || []).length > (head.match(/,/g) || []).length ? ';' : ',';
  const cols = head.split(sep).map((c) => c.trim());
  if (!cols.includes('product') || !cols.includes('price_key')) return { error: 'supabase/stripe/catalog.csv has no product and price_key columns' };
  const at = cols.indexOf('product');
  // the first cell of a line never holds a quoted separator in this catalogue (a product id), so a split is enough
  const products = new Set(lines.map((l) => l.split(sep)[at]?.trim()).filter(Boolean));
  return { products: products.size, prices: lines.length };
}

/** A promise that gives up after `ms` (null), so that a slow forge never holds the review. */
const within = (promise, ms) => Promise.race([promise, new Promise((r) => setTimeout(() => r(null), ms))]);

const GITHUB_TTL = 2 * 60 * 1000;

/** What the forge holds for a repository and an environment, kept two minutes (a fill or a re-read answers at once). */
async function githubOf(corral, r, githubEnv, { fresh = false } = {}) {
  const key = `github:${r.name}:${githubEnv}`;
  const saved = await corral.storage.get(key);
  if (!fresh && saved && Date.now() - saved.at < GITHUB_TTL) return saved.value;
  const value = await within(published(corral, r.name, githubEnv).catch(() => null), 30000);
  if (value) await corral.storage.set(key, { at: Date.now(), value });
  return value;
}

/** Forgets what the forge held for a repository (after a publish). */
async function forgetGithub(corral, repo) {
  for (const env of ['production', 'staging', 'development']) await corral.storage.set(`github:${repo}:${env}`, null);
}

/**
 * The whole review: one entry per repository, its environment, its lines, its Stripe catalogue. It says what it reads
 * as it goes; the vault comes first (Corral asks its passphrase, at the top of the window, when it is closed), then
 * the forge for every repository at once, each read given at most 30 seconds.
 */
async function review(corral, repos, channel, { fresh = false } = {}) {
  const problems = [];
  await corral.out('Review: reading the vault (if it is closed, Corral asks its passphrase at the top of the window)…', 'info');
  const template = await readTemplate(corral);
  // a closed vault waits for its passphrase: past 20 seconds the review goes on without it, and says so
  const inventory = (await within(corral.vault.inventory().catch((e) => { problems.push(`vault: ${e.message}`); return []; }), 20000)) ?? (problems.push('vault: no answer in 20 seconds (closed? its passphrase is asked at the top of the window)'), []);
  const known = await environmentsOf(corral);
  const prepared = await Promise.all(repos.map(async (r) => {
    const ci = await corral.readFile(path.join(r.dir, 'ci', 'ci.yml')).catch(() => '');
    const env = environmentOf(channel, ci, known);
    const targets = inventory.length ? await corral.vault.targets(r.name, env.vault).catch(() => null) : null;
    return { r, env, targets };
  }));
  await corral.out(`Review: reading the forge for ${repos.length} ${repos.length === 1 ? 'repository' : 'repositories'}…`, 'info');
  const out = await Promise.all(prepared.map(async ({ r, env, targets }) => {
    const gh = await githubOf(corral, r, env.github, { fresh });
    const rows = reviewRows({ repo: r.name, env: env.vault, githubEnv: env.github, template, inventory, targets, found: gh?.found || null });
    return { repo: r.name, dir: r.dir, env, slug: gh?.slug || '', github: !!gh, rows, stripe: await stripeOf(corral, r.dir) };
  }));
  out.problems = problems;
  return out;
}

module.exports = { environmentOf, environmentsOf, reviewRows, review, published, readTemplate, stripeOf, optional, forgetGithub, STRIPE_CATALOG };
