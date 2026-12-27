'use strict';
/**
 * GitHub as the forge of the vault, through the GitHub CLI (gh, signed in once with `gh auth login`).
 * Levels never mixed: repository (every job), environment (the jobs that declare it: deliveries), organization (only
 * where GitHub lets it reach the repository), Dependabot (its own store). Corral decides the level of each entry from
 * the workflows and .github/dependabot.yml (corral.vault.plan); a secret is given to gh on its standard input.
 */

/** The environments of the vault: those of Corral (CORRAL_ENVIRONMENTS). */
const environmentsOf = async (corral) => (await corral.vault.environments?.()) || [{ id: 'dev', forge: '' }, { id: 'staging', forge: 'staging' }, { id: 'prod', forge: 'production' }];
const LEVEL = { repository: 'repository', environment: 'environment', organization: 'organization', dependabot: 'Dependabot' };

async function gh(corral, args, input) {
  const until = Number(await corral.storage.get('github-rate-until')) || 0;
  if (until > Date.now()) throw Object.assign(new Error('GitHub API rate limit: retry after ' + new Date(until).toISOString()), { code: 'GITHUB_RATE_LIMIT' });
  const r = await corral.exec('gh', args, { timeout: 60000, input });
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout || '').trim().split('\n')[0];
    if (r.code === 127) throw new Error('GitHub CLI not found: install it (https://cli.github.com) and run gh auth login.');
    if (/rate limit|abuse detection|HTTP 429/i.test(msg)) {
      // gh does not expose response headers for every command; conservatively pause, never retry a write.
      const until = Date.now() + (/API rate limit exceeded for user|primary rate limit/i.test(msg) ? 3600000 : 60000);
      await corral.storage.set('github-rate-until', until);
      throw Object.assign(new Error('GitHub API rate limit: retry after ' + new Date(until).toISOString()), { code: 'GITHUB_RATE_LIMIT' });
    }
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
  return { owner: m[1], name: m[2], slug: m[1] + '/' + m[2], repo };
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
    const names = await json(corral, ['api', route, '--jq', '[.repositories[].name]']).catch(e => { if (e.code === 'GITHUB_RATE_LIMIT' || /HTTP 403|HTTP 429/i.test(e.message)) throw e; return []; });
    args = [...args, '--visibility', 'selected', '--repos', [...new Set([...names, s.name])].join(',')];
  }
  if (secret) await gh(corral, args, value);
  else await gh(corral, [...args, '--body', value]);
}

/** Every variable and secret of a repository on GitHub: [{ name, kind, level, environment, updated }]. */
async function remoteOf(corral, s) {
  if (corral.forge?.keys && s.repo) {
    const result = await corral.forge.keys(s.repo);
    if (result.problems?.length) throw new Error('Incomplete GitHub scan; no cleanup: ' + result.problems.join('; '));
    return { list: (result.keys || []).map(x => ({ name: x.key, kind: x.kind, level: x.level, environment: x.environment || '', updated: x.updated || '' })), envs: [] };
  }
  const out = [];
  const add = (list, kind, level, environment = '') => { for (const x of list || []) out.push({ name: x.name, kind, level, environment, updated: x.updatedAt || x.updated_at || '' }); };
  add(await json(corral, ['secret', 'list', '--repo', s.slug, '--json', 'name,updatedAt']), 'secret', 'repository');
  add(await json(corral, ['variable', 'list', '--repo', s.slug, '--json', 'name,updatedAt']), 'variable', 'repository');
  add(await json(corral, ['secret', 'list', '--repo', s.slug, '--app', 'dependabot', '--json', 'name,updatedAt']).catch(e => { if (e.code === 'GITHUB_RATE_LIMIT' || /HTTP 403|HTTP 429/i.test(e.message)) throw e; return []; }), 'secret', 'dependabot');
  const envs = await json(corral, ['api', 'repos/' + s.slug + '/environments', '--jq', '[.environments[].name]']).catch(e => { if (e.code === 'GITHUB_RATE_LIMIT' || /HTTP 403|HTTP 429/i.test(e.message)) throw e; return []; });
  for (const e of envs) {
    add(await json(corral, ['secret', 'list', '--repo', s.slug, '--env', e, '--json', 'name,updatedAt']).catch(e => { if (e.code === 'GITHUB_RATE_LIMIT' || /HTTP 403|HTTP 429/i.test(e.message)) throw e; return []; }), 'secret', 'environment', e);
    add(await json(corral, ['variable', 'list', '--repo', s.slug, '--env', e, '--json', 'name,updatedAt']).catch(e => { if (e.code === 'GITHUB_RATE_LIMIT' || /HTTP 403|HTTP 429/i.test(e.message)) throw e; return []; }), 'variable', 'environment', e);
  }
  const orgS = await json(corral, ['api', 'repos/' + s.slug + '/actions/organization-secrets', '--jq', '[.secrets[] | {name, updated_at}]']).catch(e => { if (e.code === 'GITHUB_RATE_LIMIT' || /HTTP 403|HTTP 429/i.test(e.message)) throw e; return []; });
  const orgV = await json(corral, ['api', 'repos/' + s.slug + '/actions/organization-variables', '--jq', '[.variables[] | {name, updated_at}]']).catch(e => { if (e.code === 'GITHUB_RATE_LIMIT' || /HTTP 403|HTTP 429/i.test(e.message)) throw e; return []; });
  add(orgS, 'secret', 'organization'); add(orgV, 'variable', 'organization');
  return { list: out, envs };
}
const where = r => LEVEL[r.level] + (r.environment ? ' ' + r.environment : '');
const remoteId = r => encodeURIComponent(JSON.stringify([r.name, r.kind, r.level, r.environment || '']));
const targetId = (name, kind, level, environment = '') => remoteId({ name, kind, level, environment });
const uniq = (items, key) => [...new Map(items.map(x => [key(x), x])).values()];
const groupId = r => JSON.stringify([r.name, r.kind]);
const FILTERS = { published: 'In the vault', missing: 'Not on GitHub', novault: 'Not in the vault', duplicate: 'Duplicate outside planned level', multi: 'Multiple copies (review)', extra: 'Neither vault nor pipeline knows it' };
async function inventory(corral, repo) {
  const keys = await corral.vault.keys(repo);
  const plans = await Promise.all((await environmentsOf(corral)).map(e => corral.vault.targets(repo, e.id)));
  const expected = new Set(), known = new Set(Object.keys(keys));
  for (const p of plans) {
    for (const m of p.missing || []) known.add(m.key);
    for (const e of p.entries || []) {
      if (e.referenced === false) continue;
      known.add(e.key);
      expected.add(targetId(e.key, e.secret ? 'secret' : 'variable', e.level || 'repository', e.environment || ''));
      if (e.dependabot) expected.add(targetId(e.key, 'secret', 'dependabot'));
    }
  }
  return { keys, expected, known };
}
async function selection(args, corral) {
  const ids = new Set(String(args.ids || '').split(',').filter(Boolean));
  if (!ids.size) throw Error('Select at least one row first.');
  const saved = await corral.storage.get('remote-selection');
  if (!saved || args.repo !== saved.repo) throw Error('Selection expired: read the repository again.');
  const rows = saved.rows.filter(r => ids.has(r.id));
  if (rows.length !== ids.size) throw Error('Selection expired: read the repository again.');
  return rows;
}
async function summary(corral, selected, eligible) {
  if (selected > eligible) await corral.out(`${selected - eligible} selected row(s) ineligible and kept.`, 'warn');
}


module.exports = {
  async publish({ repo, env = 'prod', only = '', exact = false }, corral) {
    const s = await slugOf(corral, repo);
    const p = await corral.vault.plan(repo, env, 'To publish CI-referenced keys to GitHub (' + s.slug + ').');
    p.entries = p.entries.filter(e => e.referenced !== false);
    // --only KEY[,KEY]: these keys alone (the review and the confirmation still come)
    const keep = String(only || '').split(',').map(x => x.trim()).filter(Boolean);
    if (keep.length) {
      p.entries = p.entries.filter(e => keep.includes(e.key));
      p.missing = p.missing.filter(m => keep.includes(m.key));
      if (!p.entries.length) { corral.out(keep.join(', ') + ': not in the vault for ' + repo + ' · ' + env + ' (empty or absent): fill it first.', 'warn'); return; }
    }
    for (const m of p.missing) corral.out('Read by the pipeline but not in the vault: ' + m.key + (m.dependabot ? ' (Dependabot)' : '') + ' (corral vault set)', 'warn');
    for (const c of p.conflicts || []) if (c.referenced !== false && (!keep.length || keep.includes(c.key))) corral.out(c.key + ': several values (' + c.envs.join(', ') + ') for the one place of the repository, not sent there. Choose one in Vault and forge.', 'warn');
    if (!p.entries.length) { corral.out('Nothing in the vault for ' + repo + ' · ' + env + '.', 'warn'); return; }
    const picks = exact === true ? p.entries.map(e => ({ id: e.key })) : await corral.pick(p.entries.map(e => ({ id: e.key, label: e.key, description: (e.secret ? 'secret' : 'variable') + ' → ' + where(e) + (e.dependabot ? ' + Dependabot' : '') + ' · ' + e.why })), { title: 'Publish to ' + s.slug + ' · ' + env, many: true });
    if (!picks?.length) return;
    let chosen = p.entries.filter(e => picks.some(x => x.id === e.key));
    const levels = [{ id: 'plan', label: 'Each key at its place (recommended)' }];
    if (exact !== true && await orgAllowed(corral, s)) levels.push({ id: 'organization', label: 'Organization (this repository added to the selected ones)' });
    const lv = levels.length === 1 ? levels[0] : await corral.pick(levels, { title: 'Where on GitHub' });
    if (!lv) return;
    if (lv.id !== 'plan') chosen = chosen.map(e => ({ ...e, level: lv.id, environment: '' }));
    if (!await corral.confirm('Send ' + chosen.length + ' entr(ies) to ' + s.slug + ' ?', chosen.map(e => e.key + ' → ' + where(e) + (e.dependabot ? ' + Dependabot' : '')).join('\n'))) return;
    if (lv.id === 'plan' && corral.forge?.publish) {
      const result = await corral.forge.publish(repo, env, chosen.map(e => e.key), 'Publish CI-referenced keys to GitHub');
      return { rows: [...(result.sent || []).map(name => ({ name, detail: 'sent', state: 'ok', status: 'sent' })), ...(result.failed || []).map(e => ({ name: e.key, detail: e.why, state: 'bad', status: 'failed' }))] };
    }
    if (chosen.some(e => e.level === 'environment')) await gh(corral, ['api', '-X', 'PUT', 'repos/' + s.slug + '/environments/' + encodeURIComponent((await environmentsOf(corral)).find(e => e.id === env)?.forge || '')]);
    const rows = [];
    for (const e of chosen) {
      try {
        await write(corral, s, e, e.level, e.environment);
        rows.push({ name: e.key, detail: (e.secret ? 'secret' : 'variable') + ' → ' + where(e), state: 'ok', status: 'sent' });
        if (e.dependabot) { await write(corral, s, { ...e, secret: true }, 'dependabot'); rows.push({ name: e.key, detail: 'secret → Dependabot', state: 'ok', status: 'sent' }); }
      } catch (err) { rows.push({ name: e.key, detail: err.message, state: 'bad', status: 'failed' }); if (err.code === 'GITHUB_RATE_LIMIT') break; }
    }
    return { rows };
  },

  async remote({ repo, filter = '' }, corral) {
    const s = await slugOf(corral, repo);
    const { list } = await remoteOf(corral, s);
    const { keys, expected, known } = await inventory(corral, repo);
    const groups = new Map();
    for (const r of list) {
      const id = groupId(r);
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(r);
    }
    const records = uniq(list, remoteId).map(r => {
      const alternatives = groups.get(groupId(r)) || [];
      const plannedCopy = alternatives.some(a => expected.has(remoteId(a)));
      const duplicate = r.level !== 'organization' && !expected.has(remoteId(r)) && plannedCopy;
      const vault = !!keys[r.name] && ((keys[r.name].secret ? 'secret' : 'variable') === r.kind || (r.level === 'dependabot' && expected.has(remoteId(r))));
      const state = duplicate ? 'duplicate' : !known.has(r.name) ? 'extra' : vault ? 'published' : 'novault';
      return { ...r, id: remoteId(r), state, multi: alternatives.length > 1, exists: true, vault };
    });
    for (const [name, v] of Object.entries(keys)) {
      const kind = v.secret ? 'secret' : 'variable';
      if (!list.some(r => r.name === name && r.kind === kind)) records.push({ id: targetId(name, kind, 'vault'), name, kind, level: 'vault', environment: '', state: 'missing', exists: false, vault: true, envs: v.envs || [] });
    }
    // Metadata only; never store secret or variable values.
    await corral.storage.set('remote-selection', { repo, rows: records });
    const row = r => ({
      id: r.id, tone: r.state === 'published' ? 'ok' : r.state === 'missing' ? 'off' : 'warn',
      facets: { state: [r.state, ...(r.multi ? ['multi'] : [])], kind: r.kind, level: r.level, environment: r.environment || 'none' },
      cells: { name: r.name, kind: r.kind, level: r.level, environment: r.environment || '·', state: FILTERS[r.state], vault: r.vault ? 'yes' : 'no', updated: r.updated ? String(r.updated).slice(0, 10) : '·' },
      actions: r.exists && r.level !== 'organization' ? [{ label: 'Delete this entry', icon: 'trash', command: 'delete-selected', args: { repo } }] : [],
    });
    return { view: {
      kind: 'table', title: 'Variables and secrets on GitHub', icon: 'lock', repo, select: true, selectionScope: 'visible',
      ...(filter ? { filter: { state: filter } } : {}),
      notes: [s.slug, `${records.length} entries · ${records.filter(r => r.state === 'duplicate').length} duplicate candidates`],
      filters: [
        { id: 'state', label: 'State', options: Object.entries(FILTERS).map(([value, label]) => ({ value, label })) },
        { id: 'kind', label: 'Kind', options: ['secret', 'variable'].map(value => ({ value, label: value })) },
        { id: 'level', label: 'Level', options: [...new Set(records.map(r => r.level))].sort().map(value => ({ value, label: value })) },
        { id: 'environment', label: 'Environment', options: [...new Set(records.map(r => r.environment || 'none'))].sort().map(value => ({ value, label: value })) },
      ],
      columns: [{ id: 'name', label: 'Name', mono: true }, { id: 'kind', label: 'Kind' }, { id: 'level', label: 'Level' }, { id: 'environment', label: 'Environment' }, { id: 'state', label: 'State', state: true }, { id: 'vault', label: 'Vault' }, { id: 'updated', label: 'Updated' }],
      rows: records.map(row),
      actions: [
        { label: 'Read again', icon: 'refresh', command: 'remote', args: { repo } },
        { label: 'Delete selection', icon: 'trash', kind: 'danger', command: 'delete-selected', selection: true, args: { repo } },
        { label: 'Publish selection', icon: 'upload', command: 'publish-selected', selection: true, args: { repo }, fields: [{ id: 'env', label: 'Vault environment', type: 'select', options: (await environmentsOf(corral)).map(e => e.id), value: 'prod' }], confirm: 'Only selected keys present in the vault, using their planned levels.' },
      ],
      foot: 'Filter, then tick individual rows or the header checkbox. Organization entries are never deleted here. Multiple copies are not necessarily duplicates: leave a planned or other copy in place. Publication uses the vault plan, not the selected remote level.',
    } };
  },

  async 'delete-selected'(args, corral) {
    const chosen = await selection(args, corral);
    const s = await slugOf(corral, args.repo);
    const { list } = await remoteOf(corral, s);
    const current = new Map(list.map(r => [remoteId(r), r]));
    const { expected, known } = await inventory(corral, args.repo);
    let todo = uniq(chosen.filter(r => r.exists && r.level !== 'organization').filter(r => {
      const now = current.get(r.id);
      if (!now || (r.updated && now.updated && r.updated !== now.updated)) return false;
      if (r.state === 'extra') return !known.has(r.name);
      if (r.state === 'duplicate') return !expected.has(r.id) && list.some(a => groupId(a) === groupId(r) && expected.has(remoteId(a)));
      return true;
    }).map(r => current.get(r.id)), remoteId);
    // If a group has multiple copies, a one-click bulk delete must never
    // remove every visible copy. Keep the whole group until the user narrows it.
    const allIds = new Set(todo.map(remoteId));
    const groups = new Map();
    for (const r of list) { const g = groupId(r); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(r); }
    const blocked = new Set([...groups].filter(([, rs]) => rs.length > 1 && rs.every(r => allIds.has(remoteId(r)))).map(([g]) => g));
    todo = todo.filter(r => !blocked.has(groupId(r)));
    await summary(corral, chosen.length, todo.length);
    if (blocked.size) await corral.out('Keep at least one copy of each duplicated key before deleting a selection.', 'warn');
    if (!todo.length) return module.exports.remote({ repo: args.repo }, corral);
    if (!await corral.confirm('Delete ' + todo.length + ' selected entries from ' + s.slug + '?', todo.map(r => r.name + ' · ' + r.kind + ' · ' + where(r)).join('\n') + '\n\nPipelines that read a deleted key can fail. Secrets cannot be read back.')) return module.exports.remote({ repo: args.repo }, corral);
    let removed = 0;
    for (const r of todo) {
      try { await gh(corral, [r.level === 'dependabot' ? 'secret' : r.kind, 'delete', r.name, ...flags(s, r.level, r.environment)]); removed++; }
      catch (e) { await corral.out(r.name + ' · ' + where(r) + ': ' + e.message, 'bad'); }
    }
    await corral.out(`${removed}/${todo.length} entries deleted.`, removed === todo.length ? 'ok' : 'warn');
    return module.exports.remote({ repo: args.repo }, corral);
  },

  async 'publish-selected'(args, corral) {
    const chosen = await selection(args, corral);
    if (!(await environmentsOf(corral)).some(e => e.id === args.env)) throw Error('Choose a vault environment.');
    const eligible = chosen.filter(r => r.vault);
    await summary(corral, chosen.length, eligible.length);
    const keys = [...new Set(eligible.map(r => r.name))];
    if (keys.length) {
      const result = await module.exports.publish({ repo: args.repo, env: args.env, only: keys.join(','), exact: true }, corral);
      for (const r of result?.rows || []) await corral.out(r.name + ' · ' + r.detail + ': ' + r.status, r.state);
    }
    return module.exports.remote({ repo: args.repo }, corral);
  },

  async set({ repo, name, kind = 'secret', level = 'repository', environment = '' }, corral) {
    const s = await slugOf(corral, repo);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name || '')) throw new Error('A name: letters, digits, underscore.');
    if (level === 'organization' && !await orgAllowed(corral, s)) throw new Error('Organization level: GitHub does not let organization ' + kind + 's reach a private repository on a free plan.');
    const from = await corral.pick([{ id: 'vault', label: 'Value from the vault' }, { id: 'typed', label: 'Type the value' }], { title: name });
    if (!from) return;
    let value = null;
    if (from.id === 'vault') {
      const env = await corral.pick((await environmentsOf(corral)).map(e => e.id), { title: 'Environment of the vault' });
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
    return module.exports.remote({ repo, filter: 'extra' }, corral);
  },
};
