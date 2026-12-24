'use strict';
/**
 * The vault beside what is really published on GitHub, repository by repository: the secrets and variables of the
 * repository, of its environments (staging, production), of Dependabot, and those of the organization it can see.
 *
 *   missing     the vault has it, Publish would send it there, GitHub does not have it
 *   elsewhere   published, but not where Publish puts it (repository instead of environment, or the reverse)
 *   different   a variable whose value on GitHub is not the one of the vault (compared inside the vault)
 *   not in the vault   read by the workflows, absent from the vault (on GitHub or not)
 *   extra       on GitHub, unknown to the vault and to the workflows
 *   stale       published more than DRIFT_STALE_DAYS days ago (default 180)
 *
 * Beside each key, its state in the vault for that environment: filled, empty (declared, no value yet: Publish would
 * send nothing) or absent.
 *
 * The cleaning: a key GitHub holds and nothing needs (extra), or a copy at the wrong level (elsewhere), is deleted from
 * GitHub (one by one, or all the extras at once, each time after a confirmation); a missing key is published alone
 * (Publish of Corral with --only); an empty or absent key is filled from the table (written into the vault by Corral).
 * The organization level is never deleted from here: it is shared by every repository.
 *
 * Names and dates only: the values of the secrets cannot be read back from GitHub, and the plugin never sees a value
 * of the vault (variables are compared by Corral, inside the vault).
 */
const ENVS = ['staging', 'prod'];
const ENV_OF = { staging: 'staging', prod: 'production' };
const DAY = 86400000;

/** The items of one list of the GitHub API (every page): one JSON object per line, through --jq. */
async function gh(corral, path, field) {
  const r = await corral.exec('gh', ['api', '--paginate', path, '--jq', `.${field}[]`], { timeout: 60000 });
  if (r.code === 127) throw new Error('GitHub CLI not found: install it (https://cli.github.com) and run gh auth login.');
  if (r.code) return { error: (r.stderr || r.stdout || '').trim().split('\n')[0] || `exit ${r.code}` };
  const items = [];
  for (const line of String(r.stdout || '').split('\n')) { const t = line.trim(); if (t) try { items.push(JSON.parse(t)); } catch { /* not an item */ } }
  return { items };
}

async function slugOf(corral, r) {
  const o = (await corral.exec('git', ['remote', 'get-url', 'origin'], { cwd: r.dir, timeout: 15000 })).stdout.trim();
  const m = /github\.com[:/](.+?)(?:\.git)?\/?$/.exec(o);
  return m ? m[1] : null;
}

/** What GitHub holds for one repository: { 'repository::KEY': { kind, updated, value? }, 'environment:production:KEY', 'dependabot::KEY', 'organization::KEY' }. */
async function published(corral, slug) {
  const found = {}, problems = [];
  const add = (level, env, items, kind) => { for (const x of items) found[`${level}:${env}:${x.name}`] = { level, environment: env, key: x.name, kind, updated: x.updated_at || x.created_at || '', value: kind === 'variable' ? x.value : undefined }; };
  const read = async (path, field, level, env, kind) => { const res = await gh(corral, path, field); if (res.error) { problems.push(`${path}: ${res.error}`); return; } add(level, env, res.items, kind); };
  await read(`repos/${slug}/actions/secrets?per_page=100`, 'secrets', 'repository', '', 'secret');
  await read(`repos/${slug}/actions/variables?per_page=30`, 'variables', 'repository', '', 'variable');
  await read(`repos/${slug}/dependabot/secrets?per_page=100`, 'secrets', 'dependabot', '', 'secret');
  await read(`repos/${slug}/actions/organization-secrets?per_page=100`, 'secrets', 'organization', '', 'secret');
  await read(`repos/${slug}/actions/organization-variables?per_page=30`, 'variables', 'organization', '', 'variable');
  const envs = await gh(corral, `repos/${slug}/environments?per_page=100`, 'environments');
  for (const e of (envs.items || []).map((x) => x.name)) {
    await read(`repos/${slug}/environments/${encodeURIComponent(e)}/secrets?per_page=100`, 'secrets', 'environment', e, 'secret');
    await read(`repos/${slug}/environments/${encodeURIComponent(e)}/variables?per_page=30`, 'variables', 'environment', e, 'variable');
  }
  return { found, problems };
}

/** The rows of one repository: what the vault would publish beside what GitHub has. */
function drift({ repo, slug, plans, found, inVault, now = Date.now(), staleDays = 180 }) {
  const rows = [];
  const seen = new Set();
  const age = (d) => (d ? Math.floor((now - Date.parse(d)) / DAY) : null);
  const at = (level, env, key) => found[`${level}:${env}:${key}`];
  const where = (level, env) => (level === 'environment' ? `environment ${env}` : level);
  const settings = `https://github.com/${slug}/settings/secrets/actions`;
  const push = (row) => { const old = row.updated ? age(row.updated) : null; const stale = old !== null && old > staleDays; rows.push({ ...row, repo, slug, age: old, stale, url: settings }); };
  for (const env of ENVS) {
    const plan = plans[env];
    if (!plan) continue;
    for (const e of plan.entries) {
      const level = e.level === 'environment' ? 'environment' : 'repository';
      const target = level === 'environment' ? e.environment : '';
      const id = `${level}:${target}:${e.key}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const here = at(level, target, e.key);
      const org = level === 'repository' && at('organization', '', e.key);
      const other = level === 'environment' ? at('repository', '', e.key) : ENVS.map((x) => at('environment', ENV_OF[x], e.key)).find(Boolean);
      const base = { key: e.key, env, kind: e.secret ? 'secret' : 'variable', level: where(level, target) };
      if (here) push({ ...base, state: 'published', updated: here.updated, compare: here.kind === 'variable' ? { repo, key: e.key, env, value: here.value ?? '' } : null });
      else if (org) push({ ...base, state: 'published', detail: 'by the organization', updated: org.updated });
      else if (other) push({ ...base, state: 'elsewhere', detail: `found at the ${where(other.level, other.environment)} level`, updated: other.updated, at: { level: other.level, environment: other.environment, kind: other.kind } });
      else push({ ...base, state: 'missing' });
      if (e.dependabot) {
        const d = at('dependabot', '', e.key);
        seen.add(`dependabot::${e.key}`);
        push({ ...base, level: 'dependabot', state: d ? 'published' : 'missing', updated: d?.updated });
      }
    }
    for (const m of plan.missing || []) {
      if (seen.has(`missing:${m.key}`)) continue;
      seen.add(`missing:${m.key}`);
      const anywhere = Object.values(found).find((f) => f.key === m.key);
      push({ key: m.key, env, kind: m.kind, level: anywhere ? where(anywhere.level, anywhere.environment) : '', state: 'novault', detail: anywhere ? 'on GitHub only' : 'nowhere', updated: anywhere?.updated, onGithub: !!anywhere, at: anywhere ? { level: anywhere.level, environment: anywhere.environment, kind: anywhere.kind } : null });
      if (anywhere) seen.add(`${anywhere.level}:${anywhere.environment}:${m.key}`);
    }
  }
  const known = new Set([...rows.map((r) => r.key), ...inVault]);
  for (const f of Object.values(found)) {
    if (f.level === 'organization' || seen.has(`${f.level}:${f.environment}:${f.key}`) || known.has(f.key)) continue;
    push({ key: f.key, env: '', kind: f.kind, level: where(f.level, f.environment), state: 'extra', updated: f.updated, at: { level: f.level, environment: f.environment, kind: f.kind } });
  }
  return rows;
}

const LABEL = { published: 'published', missing: 'missing on GitHub', elsewhere: 'not at its level', different: 'different value', novault: 'not in the vault', extra: 'extra on GitHub' };
const TONE = { published: 'ok', missing: 'bad', elsewhere: 'warn', different: 'warn', novault: 'bad', extra: 'info' };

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

/** The GitHub API path of one secret or variable, at its level; null for the organization (never deleted here). */
function pathOf(slug, { level, environment, kind }, key) {
  const what = kind === 'variable' ? 'variables' : 'secrets';
  const k = encodeURIComponent(key);
  if (level === 'repository') return `repos/${slug}/actions/${what}/${k}`;
  if (level === 'environment') return `repos/${slug}/environments/${encodeURIComponent(environment)}/${what}/${k}`;
  if (level === 'dependabot') return `repos/${slug}/dependabot/secrets/${k}`;
  return null;
}

/** Deletes one secret or variable from GitHub; '' when done, else the reason. */
async function remove(corral, slug, at, key) {
  const path = pathOf(slug, at, key);
  if (!path) return 'the organization level is shared by every repository: delete it in the settings of the organization';
  const r = await corral.exec('gh', ['api', '-X', 'DELETE', path], { timeout: 30000 });
  return r.code ? ((r.stderr || r.stdout || '').trim().split('\n')[0] || `exit ${r.code}`) : '';
}

const VAULT = { filled: 'filled', empty: 'empty (no value)', absent: 'absent' };

module.exports = {
  drift, published, vaultState, pathOf,

  /** The table: every repository of the fleet hosted on GitHub (or the one given). */
  async check({ repo } = {}, corral) {
    const staleDays = Number(await corral.env('DRIFT_STALE_DAYS')) || 180;
    await corral.storage.set('last', { repo: repo || '' });
    const fleet = (await corral.fleet()).filter((r) => r.cloned && r.enabled !== false && (!repo || r.name === repo));
    const inventory = await corral.vault.inventory().catch(() => []);
    const shared = new Set((inventory.find((s) => s.scope === 'shared')?.keys || []).map((k) => k.key));
    await corral.out(`Reading GitHub for ${fleet.length} repositories…`, 'dim');
    const results = await pool(fleet, 4, async (r) => {
      const slug = await slugOf(corral, r);
      if (!slug) return { repo: r.name, skipped: 'not on GitHub' };
      const plans = {};
      for (const env of ENVS) plans[env] = await corral.vault.targets(r.name, env).catch(() => null);
      const { found, problems } = await published(corral, slug);
      const inVault = new Set([...shared, ...(inventory.find((s) => s.scope === r.name)?.keys || []).map((k) => k.key)]);
      return { repo: r.name, slug, rows: drift({ repo: r.name, slug, plans, found, inVault, staleDays }), problems };
    });
    const all = results.flatMap((x) => x.rows || []);
    // variables: their value on GitHub against the vault, compared by Corral (no value comes back)
    const compares = all.filter((x) => x.compare);
    if (compares.length) {
      const states = await corral.vault.compare(compares.map((x) => x.compare)).catch(() => []);
      compares.forEach((x, i) => { if (states[i]?.state === 'different') x.state = 'different'; });
    }
    for (const x of all) delete x.compare;
    for (const x of all) {
      const v = x.env ? vaultState(inventory, x.repo, x.key, x.env) : null;
      x.vault = v?.state || '';
      x.scope = v?.scope || x.repo;
    }
    const rows = all.map((x, i) => {
      const actions = [];
      if (x.env && x.vault !== 'filled')
        actions.push({ label: 'Fill', icon: 'edit', command: 'fill', args: { repo: x.repo, scope: x.scope, key: x.key, env: x.env, secret: x.kind === 'secret' ? '1' : '' },
          confirm: `${x.key} · ${x.scope} · ${x.env}: written into the vault by Corral`, fields: [{ id: 'value', label: `${x.key} (${x.env})`, type: x.kind === 'secret' ? 'password' : 'text' }] });
      if (['missing', 'elsewhere', 'different'].includes(x.state) && x.env && x.vault === 'filled')
        actions.push({ label: 'Publish', icon: 'upload', command: 'publish', args: { repo: x.repo, env: x.env, key: x.key } });
      if (x.at && x.slug && ['extra', 'elsewhere', 'novault'].includes(x.state) && x.at.level !== 'organization')
        actions.push({ label: 'Delete from GitHub', icon: 'trash', command: 'remove', args: { repo: x.repo, slug: x.slug, key: x.key, level: x.at.level, environment: x.at.environment || '', kind: x.at.kind },
          confirm: `Delete ${x.key} from ${x.slug} (${x.level}) on GitHub? ${x.state === 'extra' ? 'Nothing in the vault nor in the workflows needs it.' : x.state === 'elsewhere' ? 'The vault publishes it at another level.' : 'The workflows read it and the vault does not have it: fill the vault first if it is still needed.'}` });
      return {
        id: `${x.repo}|${x.env}|${x.level}|${x.key}|${i}`,
        tone: x.state === 'published' && x.stale ? 'warn' : x.state === 'published' && x.vault === 'empty' ? 'warn' : TONE[x.state],
        url: x.url, urlTitle: 'Secrets and variables on GitHub',
        facets: { state: [x.state, ...(x.stale ? ['stale'] : []), ...(x.vault && x.vault !== 'filled' ? ['vault-' + x.vault] : [])], repo: x.repo },
        actions,
        cells: {
          key: x.key, repo: x.repo, env: x.env || '·', level: x.level || '·',
          state: LABEL[x.state] + (x.detail ? ` (${x.detail})` : ''),
          vault: x.vault ? { text: VAULT[x.vault], tone: x.vault === 'filled' ? 'ok' : 'bad' } : '·',
          kind: x.kind, updated: x.updated ? `${x.updated.slice(0, 10)}${x.age !== null ? ` (${x.age} d)` : ''}` : '·',
        },
      };
    });
    const extras = all.filter((x) => x.state === 'extra' && x.at && x.at.level !== 'organization' && x.slug);
    await corral.storage.set('extras', extras.map((x) => ({ repo: x.repo, slug: x.slug, key: x.key, at: x.at })));
    const count = (s) => all.filter((x) => x.state === s).length;
    const skipped = results.filter((x) => x.skipped || x.error).map((x) => `${x.repo}: ${x.skipped || x.error}`);
    const problems = results.flatMap((x) => (x.problems || []).map((p) => `${x.repo}: ${p}`));
    return {
      view: {
        kind: 'table', title: 'Vault and GitHub', icon: 'lock',
        notes: [`${fleet.length} repositories`, `${count('missing')} missing, ${count('novault')} not in the vault, ${count('different')} different, ${count('elsewhere')} elsewhere, ${count('extra')} extra`, `${all.filter((x) => x.vault === 'empty').length} empty in the vault`, `${all.filter((x) => x.stale).length} older than ${staleDays} days`],
        filters: [
          { id: 'state', label: 'State', options: Object.keys(LABEL).map((k) => ({ value: k, label: LABEL[k] })).concat([{ value: 'stale', label: `older than ${staleDays} days` }, { value: 'vault-empty', label: 'empty in the vault' }, { value: 'vault-absent', label: 'absent from the vault' }]) },
          { id: 'repo', label: 'Repository', options: [...new Set(all.map((x) => x.repo))].sort().map((x) => ({ value: x, label: x })) },
        ],
        columns: [{ id: 'key', label: 'Key', mono: true }, { id: 'repo', label: 'Repository' }, { id: 'env', label: 'Env' }, { id: 'level', label: 'On GitHub' }, { id: 'state', label: 'GitHub', state: true }, { id: 'vault', label: 'Vault', state: true }, { id: 'kind', label: 'Kind' }, { id: 'updated', label: 'Published' }],
        rows,
        problems: [...skipped, ...problems].slice(0, 8),
        empty: 'Nothing to compare: no repository of the fleet on GitHub.',
        actions: [
          { label: 'Read again', icon: 'refresh', command: 'check', args: repo ? { repo } : {} },
          ...(extras.length ? [{ label: `Delete the ${extras.length} extra on GitHub`, icon: 'trash', command: 'cleanup', args: {}, confirm: `Delete from GitHub ${extras.length} secret(s) and variable(s) that nothing needs (neither the vault nor the workflows): ${extras.slice(0, 12).map((x) => `${x.repo} ${x.key}`).join(', ')}${extras.length > 12 ? '…' : ''}. The organization level is left alone.` }] : []),
        ],
        foot: 'Secrets cannot be read back from GitHub: they are compared by name and date. Variables are compared with the vault by Corral, without any value reaching the plugin. Vault: filled, empty (declared without a value: Publish sends nothing) or absent. Publish sends that key alone (Corral asks first); Fill writes into the vault; Delete removes it from GitHub, never at the organization level.',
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

  /** One value written into the vault by Corral (which asks first); empty: declared, to fill later. */
  async fill({ repo, scope, key, env, value = '', secret = '' }, corral) {
    if (!key || !ENVS.includes(env)) throw new Error('A key and an environment (staging or prod).');
    const r = await corral.vault.fill([{ scope: scope || repo, key, env, value: String(value).trim(), secret: secret === '1' }]);
    await corral.out(`${key} · ${env}: ${r.set?.length ? 'written to the vault' : r.pending?.length ? 'declared, still empty' : 'already in the vault (kept)'}`, 'ok');
    return module.exports.check(await corral.storage.get('last') || {}, corral);
  },

  /** Deletes one secret or variable from GitHub (never at the organization level). */
  async remove({ repo, slug, key, level, environment = '', kind }, corral) {
    if (!slug || !key || !level) throw new Error('A repository, a key and a level.');
    const why = await remove(corral, slug, { level, environment, kind }, key);
    await corral.out(why ? `${repo} ${key}: not deleted (${why})` : `${repo} ${key}: deleted from GitHub (${level}${environment ? ` ${environment}` : ''})`, why ? 'bad' : 'ok');
    return module.exports.check(await corral.storage.get('last') || {}, corral);
  },

  /** Deletes from GitHub every extra of the last check (nothing needs them), then the check again. */
  async cleanup(_args, corral) {
    const extras = (await corral.storage.get('extras')) || [];
    let done = 0;
    for (const x of extras) {
      const why = await remove(corral, x.slug, x.at, x.key);
      if (why) await corral.out(`${x.repo} ${x.key}: not deleted (${why})`, 'bad');
      else done++;
    }
    await corral.out(`${done} of ${extras.length} deleted from GitHub`, done === extras.length ? 'ok' : 'warn');
    return module.exports.check(await corral.storage.get('last') || {}, corral);
  },
};
