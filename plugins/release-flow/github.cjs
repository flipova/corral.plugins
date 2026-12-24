'use strict';
/**
 * The keys of a release sent from the vault to GitHub, by the release flow itself (no other plugin): Corral hands the
 * values over for that purpose only (corral.vault.plan, which asks first), they go to gh on its standard input (a
 * secret) or as its body (a variable), and are never written anywhere else nor shown.
 *
 * Levels as Corral plans them: repository, environment (the GitHub environment of the channel, created if needed),
 * Dependabot, organization (only where GitHub lets it reach the repository: on a free plan a private repository does
 * not see organization secrets, the key then goes to the repository).
 */

const ENV_OF = { dev: 'development', staging: 'staging', prod: 'production' };

async function gh(corral, args, input) {
  const r = await corral.exec('gh', args, { timeout: 60000, input });
  if (r.code !== 0) {
    if (r.code === 127) throw new Error('GitHub CLI not found: install it (https://cli.github.com) and run gh auth login.');
    throw new Error(`gh ${args.slice(0, 3).join(' ')}: ${(r.stderr || r.stdout || '').trim().split('\n')[0]}`);
  }
  return r.stdout || '';
}

/** owner/name of a repository, from the origin of its clone; null when it is not on github.com. */
async function slugOf(corral, dir) {
  const o = await corral.exec('git', ['remote', 'get-url', 'origin'], { cwd: dir, timeout: 15000 });
  const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\s*$/.exec(o.stdout || '');
  return m ? { owner: m[1], name: m[2], slug: `${m[1]}/${m[2]}` } : null;
}

/** The flags of gh for one level. */
function flags(s, level, environment) {
  if (level === 'environment') return ['--repo', s.slug, '--env', environment];
  if (level === 'dependabot') return ['--repo', s.slug, '--app', 'dependabot'];
  if (level === 'organization') return ['--org', s.owner];
  return ['--repo', s.slug];
}

/** Organization secrets and variables reach a private repository on paid plans only. */
async function orgReaches(corral, s) {
  const repo = JSON.parse((await gh(corral, ['api', `repos/${s.slug}`]).catch(() => '{}')) || '{}');
  if (repo.visibility === 'public') return true;
  const org = JSON.parse((await gh(corral, ['api', `orgs/${s.owner}`]).catch(() => '{}')) || '{}');
  return !!org?.plan?.name && org.plan.name !== 'free';
}

/** One entry written at one level; an organization entry keeps the repositories it already reaches. */
async function write(corral, s, e, level, environment) {
  let args = [e.secret ? 'secret' : 'variable', 'set', e.key, ...flags(s, level, environment)];
  if (level === 'organization') {
    const route = `orgs/${s.owner}/actions/${e.secret ? 'secrets' : 'variables'}/${e.key}/repositories`;
    const names = JSON.parse((await gh(corral, ['api', route, '--jq', '[.repositories[].name]']).catch(() => '[]')) || '[]');
    args = [...args, '--visibility', 'selected', '--repos', [...new Set([...names, s.name])].join(',')];
  }
  if (e.secret) await gh(corral, args, e.value);
  else await gh(corral, [...args, '--body', e.value]);
}

/**
 * Sends these keys of one repository and one vault environment to GitHub: { sent: [key], failed: [{ key, why }],
 * empty: [key] } (empty: the vault has no value there, nothing is sent).
 */
async function publishKeys(corral, repo, dir, env, keys) {
  const out = { sent: [], failed: [], empty: [] };
  const s = await slugOf(corral, dir);
  if (!s) return { ...out, failed: keys.map((key) => ({ key, why: 'not on github.com' })) };
  const plan = await corral.vault.plan(repo, env, `The release flow sends ${keys.join(', ')} to GitHub (${s.slug}, ${env}) before releasing.`);
  const entries = (plan?.entries || []).filter((e) => keys.includes(e.key));
  for (const k of keys) if (!entries.some((e) => e.key === k)) out.empty.push(k);
  const environment = ENV_OF[env] || env;
  if (entries.some((e) => e.level === 'environment')) await gh(corral, ['api', '-X', 'PUT', `repos/${s.slug}/environments/${environment}`]).catch(() => '');
  let orgOk = null;
  for (const e of entries) {
    try {
      let level = e.level || 'repository';
      if (level === 'organization') {
        if (orgOk === null) orgOk = await orgReaches(corral, s);
        if (!orgOk) level = 'repository';
      }
      await write(corral, s, e, level, level === 'environment' ? e.environment || environment : '');
      if (e.dependabot) await write(corral, s, { ...e, secret: true }, 'dependabot');
      out.sent.push(e.key);
    } catch (err) {
      out.failed.push({ key: e.key, why: err.message });
    }
  }
  return out;
}

module.exports = { publishKeys, slugOf, flags, ENV_OF };
