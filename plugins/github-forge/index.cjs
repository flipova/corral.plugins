'use strict';
/**
 * GitHub as the forge of the vault, through the GitHub CLI (gh, signed in once with `gh auth login`).
 * Levels never mixed: repository (every job), environment (the jobs that declare it: deliveries), organization (only
 * where GitHub lets it reach the repository), Dependabot (its own store). Corral decides the level of each entry from
 * the workflows and .github/dependabot.yml (corral.vault.plan); a secret is given to gh on its standard input.
 */

const ENV_OF = { staging: 'staging', prod: 'production' };
const LEVEL = { repository: 'repository', environment: 'environment', organization: 'organization', dependabot: 'Dependabot' };

async function gh(corral, args, input) {
  const r = await corral.exec('gh', args, { timeout: 60000, input });
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout || '').trim().split('\n')[0];
    if (r.code === 127) throw new Error('GitHub CLI not found: install it (https://cli.github.com) and run gh auth login.');
    throw new Error('gh ' + args.slice(0, 3).join(' ') + ': ' + msg);
  }
  return r.stdout;
}
const json = async (corral, args) => { const out = await gh(corral, args); return out.trim() ? JSON.parse(out) : []; };

/** owner/repo of a repository of the fleet, from its origin. */
async function slugOf(corral, repo) {
  if (!repo) throw new Error('Choose a repository.');
  const r = (await corral.fleet()).find(x => x.name === repo);
  if (!r?.cloned) throw new Error(repo + ': not cloned.');
  const o = await corral.exec('git', ['remote', 'get-url', 'origin'], { cwd: r.dir, timeout: 15000 });
  const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\s*$/.exec(o.stdout || '');
  if (!m) throw new Error(repo + ': origin is not on github.com.');
  return { owner: m[1], name: m[2], slug: m[1] + '/' + m[2] };
}

/** Where gh writes: the flags of a level. */
function flags(s, level, environment) {
  if (level === 'environment') { if (!environment) throw new Error('Level environment: give the environment.'); return ['--repo', s.slug, '--env', environment]; }
  if (level === 'dependabot') return ['--repo', s.slug, '--app', 'dependabot'];
  if (level === 'organization') return ['--org', s.owner];
  return ['--repo', s.slug];
}

/** Organization secrets and variables reach a private repository on paid plans only. */
async function orgAllowed(corral, s) {
  const repo = await json(corral, ['api', 'repos/' + s.slug]).catch(() => ({}));
  if (repo.visibility === 'public') return true;
  const org = await json(corral, ['api', 'orgs/' + s.owner]).catch(() => ({}));
  return !!org?.plan?.name && org.plan.name !== 'free';
}

/** Writes one entry at one level; an organization entry keeps the repositories it already reaches. */
async function write(corral, s, { key, value, secret }, level, environment) {
  const cmd = secret ? 'secret' : 'variable';
  let args = [cmd, 'set', key, ...flags(s, level, environment)];
  if (level === 'organization') {
    const route = 'orgs/' + s.owner + '/' + (secret ? 'actions/secrets/' : 'actions/variables/') + key + '/repositories';
    const names = await json(corral, ['api', route, '--jq', '[.repositories[].name]']).catch(() => []);
    args = [...args, '--visibility', 'selected', '--repos', [...new Set([...names, s.name])].join(',')];
  }
  if (secret) await gh(corral, args, value);
  else await gh(corral, [...args, '--body', value]);
}

/** Every variable and secret of a repository on GitHub: [{ name, kind, level, environment, updated }]. */
async function remoteOf(corral, s) {
  const out = [];
  const add = (list, kind, level, environment = '') => { for (const x of list || []) out.push({ name: x.name, kind, level, environment, updated: x.updatedAt || x.updated_at || '' }); };
  add(await json(corral, ['secret', 'list', '--repo', s.slug, '--json', 'name,updatedAt']), 'secret', 'repository');
  add(await json(corral, ['variable', 'list', '--repo', s.slug, '--json', 'name,updatedAt']), 'variable', 'repository');
  add(await json(corral, ['secret', 'list', '--repo', s.slug, '--app', 'dependabot', '--json', 'name,updatedAt']).catch(() => []), 'secret', 'dependabot');
  const envs = await json(corral, ['api', 'repos/' + s.slug + '/environments', '--jq', '[.environments[].name]']).catch(() => []);
  for (const e of envs) {
    add(await json(corral, ['secret', 'list', '--repo', s.slug, '--env', e, '--json', 'name,updatedAt']).catch(() => []), 'secret', 'environment', e);
    add(await json(corral, ['variable', 'list', '--repo', s.slug, '--env', e, '--json', 'name,updatedAt']).catch(() => []), 'variable', 'environment', e);
  }
  const orgS = await json(corral, ['api', 'repos/' + s.slug + '/actions/organization-secrets', '--jq', '[.secrets[] | {name, updated_at}]']).catch(() => []);
  const orgV = await json(corral, ['api', 'repos/' + s.slug + '/actions/organization-variables', '--jq', '[.variables[] | {name, updated_at}]']).catch(() => []);
  add(orgS, 'secret', 'organization'); add(orgV, 'variable', 'organization');
  return { list: out, envs };
}
const where = r => LEVEL[r.level] + (r.environment ? ' ' + r.environment : '');

module.exports = {
  async publish({ repo, env = 'prod', only = '' }, corral) {
    const s = await slugOf(corral, repo);
    const p = await corral.vault.plan(repo, env, 'To publish to GitHub (' + s.slug + ') with the GitHub CLI.');
    // --only KEY[,KEY]: these keys alone (the review and the confirmation still come)
    const keep = String(only || '').split(',').map(x => x.trim()).filter(Boolean);
    if (keep.length) {
      p.entries = p.entries.filter(e => keep.includes(e.key));
      p.missing = p.missing.filter(m => keep.includes(m.key));
      if (!p.entries.length) { corral.out(keep.join(', ') + ': not in the vault for ' + repo + ' · ' + env + ' (empty or absent): fill it first.', 'warn'); return; }
    }
    for (const m of p.missing) corral.out('Read by the pipeline but not in the vault: ' + m.key + (m.dependabot ? ' (Dependabot)' : '') + ' (corral vault set)', 'warn');
    if (!p.entries.length) { corral.out('Nothing in the vault for ' + repo + ' · ' + env + '.', 'warn'); return; }
    const picks = await corral.pick(p.entries.map(e => ({ id: e.key, label: e.key, description: (e.secret ? 'secret' : 'variable') + ' → ' + where(e) + (e.dependabot ? ' + Dependabot' : '') + ' · ' + e.why })), { title: 'Publish to ' + s.slug + ' · ' + env, many: true });
    if (!picks?.length) return;
    let chosen = p.entries.filter(e => picks.some(x => x.id === e.key));
    const levels = [{ id: 'plan', label: 'Proposed levels (recommended)' }, { id: 'repository', label: 'All at the repository level' }];
    if (ENV_OF[env]) levels.push({ id: 'environment', label: 'All in the environment ' + ENV_OF[env] });
    if (await orgAllowed(corral, s)) levels.push({ id: 'organization', label: 'Organization (this repository added to the selected ones)' });
    const lv = await corral.pick(levels, { title: 'Where on GitHub' });
    if (!lv) return;
    if (lv.id !== 'plan') chosen = chosen.map(e => ({ ...e, level: lv.id, environment: lv.id === 'environment' ? ENV_OF[env] : '' }));
    if (!await corral.confirm('Send ' + chosen.length + ' entr(ies) to ' + s.slug + ' ?', chosen.map(e => e.key + ' → ' + where(e) + (e.dependabot ? ' + Dependabot' : '')).join('\n'))) return;
    if (chosen.some(e => e.level === 'environment')) await gh(corral, ['api', '-X', 'PUT', 'repos/' + s.slug + '/environments/' + ENV_OF[env]]);
    const rows = [];
    for (const e of chosen) {
      try {
        await write(corral, s, e, e.level, e.environment);
        rows.push({ name: e.key, detail: (e.secret ? 'secret' : 'variable') + ' → ' + where(e), state: 'ok', status: 'sent' });
        if (e.dependabot) { await write(corral, s, { ...e, secret: true }, 'dependabot'); rows.push({ name: e.key, detail: 'secret → Dependabot', state: 'ok', status: 'sent' }); }
      } catch (err) { rows.push({ name: e.key, detail: err.message, state: 'bad', status: 'failed' }); }
    }
    return { rows };
  },

  async remote({ repo }, corral) {
    const s = await slugOf(corral, repo);
    const { list } = await remoteOf(corral, s);
    const keys = await corral.vault.keys(repo).catch(() => ({}));
    const rows = list.map(r => ({ name: r.name, detail: r.kind + ' · ' + where(r) + (r.updated ? ' · ' + String(r.updated).slice(0, 10) : ''), state: keys[r.name] ? 'ok' : 'warn', status: keys[r.name] ? 'in the vault' : 'not in the vault' }));
    for (const [k, v] of Object.entries(keys)) if (!list.some(r => r.name === k)) rows.push({ name: k, detail: (v.secret ? 'secret' : 'variable') + ' · vault ' + v.envs.join(', '), state: 'off', status: 'not on GitHub' });
    return { rows };
  },

  async set({ repo, name, kind = 'secret', level = 'repository', environment = '' }, corral) {
    const s = await slugOf(corral, repo);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name || '')) throw new Error('A name: letters, digits, underscore.');
    if (level === 'organization' && !await orgAllowed(corral, s)) throw new Error('Organization level: GitHub does not let organization ' + kind + 's reach a private repository on a free plan.');
    const from = await corral.pick([{ id: 'vault', label: 'Value from the vault' }, { id: 'typed', label: 'Type the value' }], { title: name });
    if (!from) return;
    let value = null;
    if (from.id === 'vault') {
      const env = await corral.pick(['dev', 'staging', 'prod'], { title: 'Environment of the vault' });
      if (!env) return;
      value = (await corral.vault.resolve(repo, env.id, 'To set ' + name + ' on GitHub.')).find(r => r.key === name)?.value ?? null;
      if (value === null) throw new Error(name + ' is not in the vault for ' + repo + ' · ' + env.id + '.');
    } else {
      value = await corral.input(name + (kind === 'secret' ? ' (secret, not shown)' : ''), { password: kind === 'secret' });
      if (value === null) return;
    }
    if (!await corral.confirm('Write ' + kind + ' ' + name + ' → ' + LEVEL[level] + (environment ? ' ' + environment : '') + ' on ' + s.slug + ' ?', 'The current value on GitHub, if any, is replaced.')) return;
    if (level === 'environment') await gh(corral, ['api', '-X', 'PUT', 'repos/' + s.slug + '/environments/' + environment]);
    await write(corral, s, { key: name, value, secret: kind === 'secret' || level === 'dependabot' }, level, environment);
    corral.out(name + ': written (' + LEVEL[level] + (environment ? ' ' + environment : '') + ').', 'ok');
  },

  async delete({ repo, name, kind = 'secret', level = 'repository', environment = '' }, corral) {
    const s = await slugOf(corral, repo);
    if (!name) throw new Error('Give the name.');
    if (level === 'organization') throw new Error('An organization entry serves other repositories: delete it from the settings of the organization.');
    if (!await corral.confirm('Delete ' + kind + ' ' + name + ' (' + LEVEL[level] + (environment ? ' ' + environment : '') + ') on ' + s.slug + ' ?', 'The pipelines that read it fail until it is set again.')) return;
    await gh(corral, [level === 'dependabot' ? 'secret' : kind, 'delete', name, ...flags(s, level, environment)]);
    corral.out(name + ': deleted.', 'ok');
  },

  async clean({ repo }, corral) {
    const s = await slugOf(corral, repo);
    const { list } = await remoteOf(corral, s);
    const keys = await corral.vault.keys(repo).catch(() => ({}));
    const plan = await corral.vault.plan(repo, 'prod', 'To see what the pipeline reads (names only are compared).').catch(() => ({ entries: [], missing: [] }));
    const known = new Set([...Object.keys(keys), ...plan.missing.map(m => m.key)]);
    const stale = list.filter(r => r.level !== 'organization' && !known.has(r.name));
    if (!stale.length) { corral.out('Nothing to clean up on ' + s.slug + ': every variable and secret is in the vault or read by the pipeline.', 'ok'); return; }
    const picks = await corral.pick(stale.map((r, i) => ({ id: String(i), label: r.name, description: r.kind + ' · ' + where(r) })), { title: 'Delete from ' + s.slug + ' (neither in the vault nor read by the pipeline)', many: true });
    if (!picks?.length) return;
    const chosen = picks.map(p => stale[+p.id]);
    if (!await corral.confirm('Delete ' + chosen.length + ' entr(ies) from ' + s.slug + ' ?', chosen.map(r => r.name + ' (' + r.kind + ', ' + where(r) + ')').join('\n'))) return;
    const rows = [];
    for (const r of chosen) {
      try { await gh(corral, [r.level === 'dependabot' ? 'secret' : r.kind, 'delete', r.name, ...flags(s, r.level, r.environment)]); rows.push({ name: r.name, detail: where(r), state: 'ok', status: 'deleted' }); }
      catch (e) { rows.push({ name: r.name, detail: e.message, state: 'bad', status: 'failed' }); }
    }
    return { rows };
  },
};
