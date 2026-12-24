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
 *   extra       on the forge, unknown to the vault and to the workflows
 *   stale       published more than DRIFT_STALE_DAYS days ago (default 180)
 *
 * Beside each key, its state in the vault for that environment: filled, empty (declared, no value yet) or absent.
 * The cleaning deletes what nothing reads (one by one, or all at once: Corral asks first, naming each key), publishes
 * one key alone (Publish of Corral with --only), fills the vault from the table, and copies into the vault a key only
 * the forge holds (a variable with its value; a secret typed again, a forge never gives it back). Never the organization level.
 * Names and dates only: a secret cannot be read back from a forge, and the plugin never sees a value of the vault.
 */
const ENVS = ['staging', 'prod'];
const ENV_OF = { staging: 'staging', prod: 'production' };
const DAY = 86400000;

const needForge = (corral) => { if (!corral.forge) throw new Error('This plugin needs a newer Corral (the forge API, permission forge): update Corral.'); };

/** What the forge holds for one repository: { 'repository::KEY': { level, environment, key, kind, updated, value? }, 'environment:production:KEY', 'dependabot::KEY', 'organization::KEY' }. */
async function published(corral, repo) {
  const r = await corral.forge.keys(repo);
  const found = {};
  for (const x of r.keys || []) found[`${x.level}:${x.environment || ''}:${x.key}`] = { level: x.level, environment: x.environment || '', key: x.key, kind: x.kind, updated: x.updated || '', value: x.kind === 'variable' ? x.value : undefined };
  return { found, problems: r.problems || [], label: r.label || 'the forge', kind: r.kind };
}

/**
 * The deployment environments the pipelines of a repository run in, read in its workflows (GitHub, Gitea:
 * .github/workflows, .gitea/workflows, .forgejo/workflows; GitLab: .gitlab-ci.yml): a name, or the quoted names of an
 * expression (${{ ... && 'staging' || 'production' }}). null when one of them cannot be read (a variable of GitLab).
 */
async function environmentsOf(corral, dir) {
  const texts = [];
  for (const sub of ['.github/workflows', '.gitea/workflows', '.forgejo/workflows']) {
    const names = await corral.list(`${dir}/${sub}`).catch(() => []);
    for (const n of names) { const f = n.split('/').pop(); if (/\.ya?ml$/.test(f)) texts.push(await corral.readFile(`${dir}/${sub}/${f}`).catch(() => '')); }
  }
  texts.push(await corral.readFile(`${dir}/.gitlab-ci.yml`).catch(() => ''));
  const used = new Set();
  let unknown = false;
  for (const text of texts) {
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
function drift({ repo, slug, plans, found, inVault, used = null, settings = '', now = Date.now(), staleDays = 180 }) {
  const rows = [];
  const seen = new Set();
  const covered = new Set();
  const age = (d) => (d ? Math.floor((now - Date.parse(d)) / DAY) : null);
  const at = (level, env, key) => found[`${level}:${env}:${key}`];
  const where = (level, env) => (level === 'environment' ? `environment ${env}` : level);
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
      else if (other) { covered.add(`${other.level}:${other.environment}:${e.key}`); push({ ...base, state: 'elsewhere', detail: `found at the ${where(other.level, other.environment)} level`, updated: other.updated, at: { level: other.level, environment: other.environment, kind: other.kind } }); }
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
      push({ key: m.key, env, kind: m.kind, level: anywhere ? where(anywhere.level, anywhere.environment) : '', state: 'novault', detail: anywhere ? 'on the forge only' : 'nowhere', updated: anywhere?.updated, onGithub: !!anywhere, at: anywhere ? { level: anywhere.level, environment: anywhere.environment, kind: anywhere.kind } : null });
      if (anywhere) covered.add(`${anywhere.level}:${anywhere.environment}:${m.key}`);
    }
  }
  // where the vault puts each key, over the environments: the other copies on the forge are duplicates
  const planned = {};
  for (const env of ENVS) for (const e of plans[env]?.entries || []) (planned[e.key] ||= []).push({ env, level: e.level === 'environment' ? 'environment' : 'repository', environment: e.level === 'environment' ? e.environment : '', dependabot: !!e.dependabot });
  const known = new Set([...rows.map((r) => r.key), ...inVault]);
  for (const f of Object.values(found)) {
    const id = `${f.level}:${f.environment}:${f.key}`;
    if (seen.has(id) || covered.has(id)) continue;
    const at = { level: f.level, environment: f.environment, kind: f.kind };
    const unusedEnv = f.level === 'environment' && used && !used.includes(f.environment);
    const plan = planned[f.key];
    if (f.level === 'organization') {
      // shared by every repository: never deleted from here; said when this repository overrides it
      const over = plan && Object.values(found).find((x) => x.key === f.key && x.level !== 'organization' && seen.has(`${x.level}:${x.environment}:${x.key}`));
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
    if (known.has(f.key)) continue;
    push({ key: f.key, env: '', kind: f.kind, level: where(f.level, f.environment), state: 'extra', updated: f.updated, at });
  }
  return rows;
}

const LABEL = { published: 'published', missing: 'missing on the forge', elsewhere: 'not at its level', different: 'different value', novault: 'not in the vault', duplicate: 'duplicate', unused: 'unused environment', extra: 'extra on the forge' };
const TONE = { published: 'ok', missing: 'bad', elsewhere: 'warn', different: 'warn', novault: 'bad', duplicate: 'warn', unused: 'warn', extra: 'info' };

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

const VAULT = { filled: 'filled', empty: 'empty (no value)', absent: 'absent' };

module.exports = {
  drift, published, vaultState, environmentsOf,

  /** The table: every repository of the fleet on its forge (or the one given). */
  async check({ repo } = {}, corral) {
    needForge(corral);
    const staleDays = Number(await corral.env('DRIFT_STALE_DAYS')) || 180;
    await corral.storage.set('last', { repo: repo || '' });
    const fleet = (await corral.fleet()).filter((r) => r.cloned && r.enabled !== false && (!repo || r.name === repo));
    const inventory = await corral.vault.inventory().catch(() => []);
    const shared = new Set((inventory.find((s) => s.scope === 'shared')?.keys || []).map((k) => k.key));
    await corral.out(`Reading the forge for ${fleet.length} repositories…`, 'dim');
    const results = await pool(fleet, 4, async (r) => {
      const info = await corral.forge.info(r.name).catch((e) => ({ error: e.message }));
      if (info.error) return { repo: r.name, skipped: info.error };
      const slug = `${info.org}/${info.repo}`;
      const plans = {};
      for (const env of ENVS) plans[env] = await corral.vault.targets(r.name, env).catch(() => null);
      const [{ found, problems }, used] = await Promise.all([published(corral, r.name), environmentsOf(corral, r.dir).catch(() => null)]);
      const inVault = new Set([...shared, ...(inventory.find((s) => s.scope === r.name)?.keys || []).map((k) => k.key)]);
      return { repo: r.name, slug, forge: info.label, rows: drift({ repo: r.name, slug, plans, found, inVault, used, settings: info.settings, staleDays }), problems };
    });
    const all = results.flatMap((x) => x.rows || []);
    // variables: their value on the forge against the vault, compared by Corral (no value comes back)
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
      const onForge = x.state === 'novault' && x.onGithub && x.env && x.at;
      if (onForge)
        actions.push(x.at.kind === 'variable'
          ? { label: 'Copy to the vault', icon: 'download', command: 'import', args: { repo: x.repo, scope: x.scope, key: x.key, env: x.env, level: x.at.level, environment: x.at.environment || '' },
            confirm: `${x.key}: the value of the forge (${x.level}) written into the vault for ${x.env} (${x.scope}) by Corral` }
          : { label: 'Copy to the vault', icon: 'download', command: 'import', args: { repo: x.repo, scope: x.scope, key: x.key, env: x.env, level: x.at.level, environment: x.at.environment || '', secret: '1' },
            confirm: `${x.key}: a forge never gives back the value of a secret. Paste it to keep it in the vault (${x.scope} · ${x.env}); empty, the key is declared there, to fill.`,
            fields: [{ id: 'value', label: `${x.key} (${x.env})`, type: 'password', placeholder: 'empty: declared in the vault, to fill' }] });
      if (x.env && x.vault !== 'filled' && !onForge)
        actions.push({ label: 'Fill', icon: 'edit', command: 'fill', args: { repo: x.repo, scope: x.scope, key: x.key, env: x.env, secret: x.kind === 'secret' ? '1' : '' },
          confirm: `${x.key} · ${x.scope} · ${x.env}: written into the vault by Corral`, fields: [{ id: 'value', label: `${x.key} (${x.env})`, type: x.kind === 'secret' ? 'password' : 'text' }] });
      if (['missing', 'elsewhere', 'different'].includes(x.state) && x.env && x.vault === 'filled')
        actions.push({ label: 'Publish', icon: 'upload', command: 'publish', args: { repo: x.repo, env: x.env, key: x.key } });
      if (x.at && ['extra', 'elsewhere', 'novault', 'duplicate', 'unused'].includes(x.state) && x.at.level !== 'organization')
        actions.push({ label: 'Delete from the forge', icon: 'trash', command: 'remove', args: { repo: x.repo, key: x.key, level: x.at.level, environment: x.at.environment || '', kind: x.at.kind } });
      return {
        id: `${x.repo}|${x.env}|${x.level}|${x.key}|${i}`,
        tone: x.state === 'duplicate' && x.relevant ? 'info' : x.state === 'published' && x.stale ? 'warn' : x.state === 'published' && x.vault === 'empty' ? 'warn' : TONE[x.state],
        url: x.url, urlTitle: 'Secrets and variables on the forge',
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
    // what nothing reads: extras, duplicates no job reads, keys of an environment no pipeline runs in
    const extras = all.filter((x) => ['extra', 'duplicate', 'unused'].includes(x.state) && !x.relevant && x.at && x.at.level !== 'organization');
    await corral.storage.set('extras', extras.map((x) => ({ repo: x.repo, key: x.key, ...x.at })));
    const count = (s) => all.filter((x) => x.state === s).length;
    const skipped = results.filter((x) => x.skipped || x.error).map((x) => `${x.repo}: ${x.skipped || x.error}`);
    const problems = results.flatMap((x) => (x.problems || []).map((p) => `${x.repo}: ${p}`));
    return {
      view: {
        kind: 'table', title: 'Vault and forge', icon: 'lock',
        notes: [`${fleet.length} repositories`, `${count('missing')} missing, ${count('novault')} not in the vault, ${count('different')} different, ${count('elsewhere')} elsewhere, ${all.filter((x) => x.state === 'duplicate' && !x.relevant).length} duplicate, ${count('unused')} in an unused environment, ${count('extra')} extra`, `${all.filter((x) => x.vault === 'empty').length} empty in the vault`, `${all.filter((x) => x.stale).length} older than ${staleDays} days`],
        filters: [
          { id: 'state', label: 'State', options: Object.keys(LABEL).map((k) => ({ value: k, label: LABEL[k] })).concat([{ value: 'stale', label: `older than ${staleDays} days` }, { value: 'vault-empty', label: 'empty in the vault' }, { value: 'vault-absent', label: 'absent from the vault' }]) },
          { id: 'repo', label: 'Repository', options: [...new Set(all.map((x) => x.repo))].sort().map((x) => ({ value: x, label: x })) },
        ],
        columns: [{ id: 'key', label: 'Key', mono: true }, { id: 'repo', label: 'Repository' }, { id: 'env', label: 'Env' }, { id: 'level', label: 'Level' }, { id: 'state', label: 'Forge', state: true }, { id: 'vault', label: 'Vault', state: true }, { id: 'kind', label: 'Kind' }, { id: 'updated', label: 'Published' }],
        rows,
        problems: [...skipped, ...problems].slice(0, 8),
        empty: 'Nothing to compare: no cloned repository of the fleet.',
        actions: [
          { label: 'Read again', icon: 'refresh', command: 'check', args: repo ? { repo } : {} },
          ...(extras.length ? [{ label: `Delete the ${extras.length} that nothing reads`, icon: 'trash', command: 'cleanup', args: {} }] : []),
        ],
        foot: 'GitHub, GitLab, Gitea or Forgejo, through Corral. Secrets cannot be read back from a forge: they are compared by name and date; variables are compared with the vault by Corral, without any value reaching the plugin. Duplicate: a second copy of a key the vault puts elsewhere (an environment copy overrides the repository one, the repository one overrides the organization); one that no job reads can go. Unused environment: no workflow of the repository runs in it. Delete asks Corral first and never touches the organization level.',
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

  /** Deletes from the forge everything of the last check that nothing reads (one confirmation for all), then the check again. */
  async cleanup(_args, corral) {
    needForge(corral);
    const extras = (await corral.storage.get('extras')) || [];
    if (!extras.length) return module.exports.check(await corral.storage.get('last') || {}, corral);
    const r = await corral.forge.remove(extras);
    for (const f of r.failed || []) await corral.out(`${f.repo} ${f.key}: not deleted (${f.why})`, 'bad');
    await corral.out(`${r.removed?.length || 0} of ${extras.length} deleted from the forge`, (r.removed?.length || 0) === extras.length ? 'ok' : 'warn');
    return module.exports.check(await corral.storage.get('last') || {}, corral);
  },
};
