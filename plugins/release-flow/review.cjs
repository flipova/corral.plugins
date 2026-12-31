'use strict';
/**
 * The review of a release: for each repository about to be released, the variables and secrets its pipeline reads in the
 * environment of the channel, whether the vault has their value, and whether the forge has them.
 *
 * One source, the one of the Vault and forge plugin and of Publish: the template of the vault, the vault and the forge
 * compared by Corral (corral.forge.check). A key kept in the vault only, optional, or of another environment is asked by
 * nobody. A template that gives no place yet: what the pipelines read decides (corral.vault.targets).
 *
 *   vault   set · missing (no value) · choose (one place, several values)
 *   github  published · missing · different (a variable) · unknown (the forge unreadable)
 *
 * A vault that stays closed stops the review: it is never taken for an empty one. Names and states only: no value ever
 * reaches the plugin.
 */
const path = require('path');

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

const line = (x) => ({ ...x, blocking: !x.optional && (x.github === 'missing' || (x.vault !== 'set' && x.github !== 'published')) });
const sorted = (rows) => rows.map(line).sort((a, b) => Number(b.blocking) - Number(a.blocking) || a.key.localeCompare(b.key) || a.env.localeCompare(b.env));

/**
 * The lines of one repository, from what Corral compared: one per value the pipeline reads, { key, kind, scope, env (of
 * the vault), vault, github, optional, blocking, note, url }. `env` is not always the one of the channel: the checks read
 * the value of the repository, which the template may take from another one.
 */
function reviewRows({ check, env, githubEnv }) {
  const unread = !!check.problems?.length, out = new Map();
  for (const r of check.rows || []) {
    if (!r.expected || !r.place || r.kept) continue;
    for (const c of r.cells) {
      if (!['repository', 'organization'].includes(c.level) && !(c.level === 'environment' && c.environment === githubEnv)) continue;
      if (c.state === 'extra' || c.state === 'kept') continue;
      const vault = c.state === 'empty' ? 'missing' : c.state === 'choose' ? 'choose' : 'set';
      const github = unread ? 'unknown' : c.state === 'different' ? 'different' : c.there ? 'published' : c.state === 'missing' ? 'missing' : 'none';
      const row = { key: r.key, kind: r.kind, scope: r.scope, env: c.env || env, vault, github, optional: !!r.optional, note: r.note || '', url: r.url || '' }, id = `${row.key}|${row.env}`;
      // the same value at two places: what is wrong is shown
      const known = out.get(id), wrong = (x) => ['missing', 'different', 'none'].includes(x.github) || x.vault !== 'set';
      if (!known || (!wrong(known) && wrong(row))) out.set(id, row);
    }
  }
  return sorted([...out.values()]);
}

/** The same lines without places in the template: what the pipelines read (targets), and what the forge holds. */
function pipelineRows({ repo, env, githubEnv, targets, found }) {
  const has = (key) => found.some((k) => k.key === key && (['repository', 'organization'].includes(k.level) || (k.level === 'environment' && k.environment === githubEnv)));
  const github = (key, none) => (!found ? 'unknown' : has(key) ? 'published' : none);
  const base = { env, optional: false, note: '', url: '' };
  return sorted([
    ...(targets?.entries || []).filter((e) => e.referenced !== false).map((e) => ({ ...base, key: e.key, kind: e.secret ? 'secret' : 'variable', scope: e.origin === 'shared' ? 'shared' : repo, vault: 'set', github: github(e.key, 'missing') })),
    ...(targets?.missing || []).map((m) => ({ ...base, key: m.key, kind: m.kind || 'variable', scope: repo, vault: 'missing', github: github(m.key, 'none') })),
  ]);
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

/** A promise that gives up after `ms`, saying so: a slow forge never holds the review. */
const within = (promise, ms) => { let timer; return Promise.race([promise, new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no answer in ${ms / 1000} seconds`)), ms); })]).finally(() => clearTimeout(timer)); };

/** Runs `fn` on every item, `n` at a time. */
async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

/** Opens the vault, once, before anything is said about it. Its passphrase is waited for; closed, the review stops there. */
async function openVault(corral) {
  await corral.out('Reading the vault (if it is closed, its passphrase is asked at the top of the window)…', 'info');
  let inventory;
  try { inventory = await corral.vault.inventory(); } catch (e) { throw new Error(`The vault was not opened (${e.message}). Nothing was checked nor released: open it in the Vault screen, then start again.`); }
  if (!Array.isArray(inventory)) throw new Error('The vault gave no answer. Nothing was checked nor released.');
}

const KEPT = 120; // seconds: a fill or a publish through Corral makes it read the forge again anyway

/**
 * The whole review: one entry per repository, { repo, dir, env, read, why, rows, stripe }. `fresh` reads the forge now
 * (before a release). A repository whose forge cannot be read says why; its missing keys are then not guessed.
 */
async function review(corral, repos, channel, { fresh = false } = {}) {
  if (!corral.forge?.check) throw new Error('The review needs a newer Corral: update the extension.');
  await openVault(corral);
  const known = await environmentsOf(corral);
  await corral.out(`Reading the forge for ${repos.length} ${repos.length === 1 ? 'repository' : 'repositories'}…`, 'info');
  return pool(repos, 4, async (r) => {
    const env = environmentOf(channel, await corral.readFile(path.join(r.dir, 'ci', 'ci.yml')).catch(() => ''), known);
    const out = { repo: r.name, dir: r.dir, env, read: true, why: '', rows: [], stripe: await stripeOf(corral, r.dir) };
    try {
      const maxAge = fresh ? 0 : KEPT, check = await within(corral.forge.check(r.name, { maxAge }), 60000);
      if (check.governed) return { ...out, rows: reviewRows({ check, env: env.vault, githubEnv: env.github }), read: !check.problems?.length, why: (check.problems || []).slice(0, 2).join('; ') };
      const [targets, keys] = await Promise.all([corral.vault.targets(r.name, env.vault), within(corral.forge.keys(r.name, { maxAge }), 60000)]);
      const read = !keys.problems?.length;
      return { ...out, rows: pipelineRows({ repo: r.name, env: env.vault, githubEnv: env.github, targets, found: read ? keys.keys || [] : null }), read, why: (keys.problems || []).slice(0, 2).join('; ') };
    } catch (e) { return { ...out, read: false, why: e.message }; }
  });
}

module.exports = { environmentOf, environmentsOf, reviewRows, pipelineRows, review, stripeOf, STRIPE_CATALOG };
