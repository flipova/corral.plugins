'use strict';
/**
 * The vault sent to hosting platforms: Supabase, Cloudflare (Workers, Pages), Vercel, Netlify, Render, Fly.io,
 * Railway, Doppler, Heroku through their APIs, Expo (EAS) through its CLI. Settings per platform and repository in the
 * storage of the plugin ({repo} and {env} are replaced), tokens in the secrets of VS Code. Values leave the vault only
 * after the user agrees, each time, and go straight to the platform.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const T = (en, fr) => ({ en, fr });
const PLATFORMS = {
  supabase: { name: 'Supabase (Edge Functions secrets)', fields: [['ref', 'Project ref (Project Settings, General: the id in the address)']], token: 'Personal access token (Account, Access Tokens)' },
  'cloudflare-workers': { name: 'Cloudflare Workers', fields: [['account', 'Account id (Workers & Pages, right column)'], ['script', 'Name of the Worker ({repo}, {env})', '{repo}']], token: 'API token (template Edit Cloudflare Workers)' },
  'cloudflare-pages': { name: 'Cloudflare Pages', fields: [['account', 'Account id'], ['project', 'Pages project ({repo})', '{repo}']], token: 'API token (permission Cloudflare Pages: Edit)' },
  vercel: { name: 'Vercel', fields: [['project', 'Project name or id ({repo})', '{repo}'], ['team', 'Team id (Team Settings, General; empty for a personal account)', '']], token: 'Token (Account Settings, Tokens)' },
  netlify: { name: 'Netlify', fields: [['account', 'Team slug or account id (Team settings, General)'], ['site', 'Site id (Site configuration, General, Site ID)']], token: 'Personal access token (User settings, Applications)' },
  render: { name: 'Render', fields: [['service', 'Service id (srv-…, in the address of the service; {env} allowed)']], token: 'API key (Account Settings, API Keys)' },
  fly: { name: 'Fly.io', fields: [['app', 'App name ({repo}, {env})', '{repo}']], token: 'Token (fly tokens create deploy, or the dashboard, Tokens)' },
  railway: { name: 'Railway', fields: [['project', 'Project id (Project Settings, General)'], ['environment', 'Environment id ({env} is replaced by its name if you use names)'], ['service', 'Service id (Service Settings; empty: shared variables)', '']], token: 'Account or team token (Account Settings, Tokens)' },
  doppler: { name: 'Doppler', fields: [['project', 'Project ({repo})', '{repo}'], ['config', 'Config ({env}: dev, stg or prd)', '{env}']], token: 'Service or personal token (Access, Service Tokens)' },
  heroku: { name: 'Heroku', fields: [['app', 'App name ({repo}, {env})', '{repo}']], token: 'API key (Account settings, API Key, or heroku authorizations:create)' },
  expo: { name: 'Expo (EAS environment variables)', fields: [], token: null, cli: { program: 'eas', install: ['npm install -g eas-cli', 'eas login'] } },
};
const ENV_NAMES = {
  doppler: { dev: 'dev', staging: 'stg', prod: 'prd' },
  vercel: { dev: 'development', staging: 'preview', prod: 'production' },
  netlify: { dev: 'dev', staging: 'deploy-preview', prod: 'production' },
  'cloudflare-pages': { dev: 'preview', staging: 'preview', prod: 'production' },
  expo: { dev: 'development', staging: 'preview', prod: 'production' },
};
const fill = (s, repo, env, id) => String(s || '').replace(/\{repo\}/g, repo).replace(/\{env\}/g, ENV_NAMES[id]?.[env] || env);

async function settings(id, repo, corral, ask) {
  const p = PLATFORMS[id];
  if (!p) throw new Error('Unknown platform: ' + id);
  const key = id + ':' + repo;
  const saved = (await corral.storage.get(key)) || (await corral.storage.get(id + ':*')) || {};
  let token = p.token ? await corral.secrets.get(id + '.token') : '';
  const complete = p.fields.every(([k, , d]) => saved[k] !== undefined || d !== undefined) && (!p.token || token);
  if (complete && !ask) return { ...Object.fromEntries(p.fields.map(([k, , d]) => [k, saved[k] ?? d])), token };
  const get = await corral.whereToGet('plugins', 'vault-cloud.' + id);
  if (get?.url) await corral.offerLink(get.url, p.name + ': ' + (get.text || 'where to find the token and the ids'));
  const out = {};
  for (const [k, label, d] of p.fields) {
    const v = await corral.input(p.name + ' · ' + repo + ' · ' + label, { value: saved[k] ?? d ?? '' });
    if (v === null) throw new Error('Cancelled.');
    out[k] = v.trim();
  }
  if (p.token) {
    const next = await corral.input(p.name + ' · ' + p.token + (token ? ' (empty: keep the current one)' : ''), { password: true });
    if (next === null) throw new Error('Cancelled.');
    if (next) { await corral.secrets.set(id + '.token', next.trim()); token = next.trim(); }
    if (!token) throw new Error(p.name + ': a token is needed.');
  }
  await corral.storage.set(key, out);
  return { ...out, token };
}
async function call(corral, url, init, what) {
  const r = await corral.fetchRaw(url, init);
  if (!r.ok) throw new Error(what + ': HTTP ' + r.status + ' ' + String(r.text || '').slice(0, 240));
  try { return r.text ? JSON.parse(r.text) : null; } catch { return r.text; }
}
const J = token => ({ authorization: 'Bearer ' + token, 'content-type': 'application/json' });

const SEND = {
  async supabase(s, rows, repo, env, corral) {
    const ok = rows.filter(r => !/^SUPABASE_/.test(r.key));
    if (ok.length < rows.length) corral.out('Supabase refuses names starting with SUPABASE_: ' + rows.filter(r => /^SUPABASE_/.test(r.key)).map(r => r.key).join(', ') + ' skipped.', 'warn');
    await call(corral, 'https://api.supabase.com/v1/projects/' + encodeURIComponent(fill(s.ref, repo, env)) + '/secrets', { method: 'POST', headers: J(s.token), body: JSON.stringify(ok.map(r => ({ name: r.key, value: r.value }))) }, 'Supabase');
    return ok.length + ' secret(s) of the Edge Functions';
  },
  async 'cloudflare-workers'(s, rows, repo, env, corral) {
    const url = 'https://api.cloudflare.com/client/v4/accounts/' + encodeURIComponent(s.account) + '/workers/scripts/' + encodeURIComponent(fill(s.script, repo, env, 'cloudflare-workers')) + '/secrets';
    for (const r of rows) await call(corral, url, { method: 'PUT', headers: J(s.token), body: JSON.stringify({ name: r.key, text: r.value, type: 'secret_text' }) }, 'Cloudflare Workers ' + r.key);
    return rows.length + ' secret(s) of the Worker ' + fill(s.script, repo, env);
  },
  async 'cloudflare-pages'(s, rows, repo, env, corral) {
    const target = ENV_NAMES['cloudflare-pages'][env];
    const vars = Object.fromEntries(rows.map(r => [r.key, { type: r.secret ? 'secret_text' : 'plain_text', value: r.value }]));
    await call(corral, 'https://api.cloudflare.com/client/v4/accounts/' + encodeURIComponent(s.account) + '/pages/projects/' + encodeURIComponent(fill(s.project, repo, env)), { method: 'PATCH', headers: J(s.token), body: JSON.stringify({ deployment_configs: { [target]: { env_vars: vars } } }) }, 'Cloudflare Pages');
    return rows.length + ' variable(s) of ' + target;
  },
  async vercel(s, rows, repo, env, corral) {
    const q = '?upsert=true' + (s.team ? '&teamId=' + encodeURIComponent(s.team) : '');
    await call(corral, 'https://api.vercel.com/v10/projects/' + encodeURIComponent(fill(s.project, repo, env)) + '/env' + q, { method: 'POST', headers: J(s.token), body: JSON.stringify(rows.map(r => ({ key: r.key, value: r.value, type: 'encrypted', target: [ENV_NAMES.vercel[env]] }))) }, 'Vercel');
    return rows.length + ' variable(s) of ' + ENV_NAMES.vercel[env];
  },
  async netlify(s, rows, repo, env, corral) {
    const context = ENV_NAMES.netlify[env];
    const base = 'https://api.netlify.com/api/v1/accounts/' + encodeURIComponent(s.account) + '/env';
    const q = '?site_id=' + encodeURIComponent(s.site);
    for (const r of rows) {
      const created = await corral.fetchRaw(base + q, { method: 'POST', headers: J(s.token), body: JSON.stringify([{ key: r.key, scopes: ['builds', 'functions', 'runtime', 'post-processing'], values: [{ value: r.value, context }], is_secret: !!r.secret && context === 'production' }]) });
      if (!created.ok) await call(corral, base + '/' + encodeURIComponent(r.key) + q, { method: 'PATCH', headers: J(s.token), body: JSON.stringify({ context, value: r.value }) }, 'Netlify ' + r.key);
    }
    return rows.length + ' variable(s) of ' + context;
  },
  async render(s, rows, repo, env, corral) {
    const id = fill(s.service, repo, env);
    for (const r of rows) await call(corral, 'https://api.render.com/v1/services/' + encodeURIComponent(id) + '/env-vars/' + encodeURIComponent(r.key), { method: 'PUT', headers: { ...J(s.token), accept: 'application/json' }, body: JSON.stringify({ value: r.value }) }, 'Render ' + r.key);
    return rows.length + ' variable(s) of ' + id + ' (a deploy applies them)';
  },
  async fly(s, rows, repo, env, corral) {
    const app = fill(s.app, repo, env);
    const query = 'mutation($input: SetSecretsInput!) { setSecrets(input: $input) { release { id } } }';
    const r = await call(corral, 'https://api.fly.io/graphql', { method: 'POST', headers: J(s.token), body: JSON.stringify({ query, variables: { input: { appId: app, secrets: rows.map(x => ({ key: x.key, value: x.value })) } } }) }, 'Fly.io');
    if (r?.errors?.length) throw new Error('Fly.io: ' + r.errors.map(e => e.message).join('; '));
    return rows.length + ' secret(s) of ' + app;
  },
  async railway(s, rows, repo, env, corral) {
    const query = 'mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }';
    const input = { projectId: s.project, environmentId: fill(s.environment, repo, env), ...(s.service ? { serviceId: s.service } : {}), variables: Object.fromEntries(rows.map(r => [r.key, r.value])) };
    const r = await call(corral, 'https://backboard.railway.com/graphql/v2', { method: 'POST', headers: J(s.token), body: JSON.stringify({ query, variables: { input } }) }, 'Railway');
    if (r?.errors?.length) throw new Error('Railway: ' + r.errors.map(e => e.message).join('; '));
    return rows.length + ' variable(s)';
  },
  async doppler(s, rows, repo, env, corral) {
    const config = fill(s.config, repo, env, 'doppler');
    await call(corral, 'https://api.doppler.com/v3/configs/config/secrets', { method: 'POST', headers: J(s.token), body: JSON.stringify({ project: fill(s.project, repo, env), config, secrets: Object.fromEntries(rows.map(r => [r.key, r.value])) }) }, 'Doppler');
    return rows.length + ' secret(s) of ' + config;
  },
  async heroku(s, rows, repo, env, corral) {
    const app = fill(s.app, repo, env);
    await call(corral, 'https://api.heroku.com/apps/' + encodeURIComponent(app) + '/config-vars', { method: 'PATCH', headers: { ...J(s.token), accept: 'application/vnd.heroku+json; version=3' }, body: JSON.stringify(Object.fromEntries(rows.map(r => [r.key, r.value]))) }, 'Heroku');
    return rows.length + ' config var(s) of ' + app;
  },
  async expo(_s, rows, repo, env, corral) {
    const dir = (await corral.fleet()).find(r => r.name === repo)?.dir;
    if (!dir) throw new Error(repo + ' is not cloned: EAS reads the project from its folder.');
    const environment = ENV_NAMES.expo[env];
    const ver = await corral.exec('eas', ['--version'], { cwd: dir, timeout: 30000 }).catch(e => ({ code: 127, stderr: e.message }));
    if (ver.code !== 0) {
      corral.out('EAS CLI is missing on this computer (eas). It is installed with npm, then eas login.', 'warn');
      if (await corral.confirm('Install EAS CLI in a terminal?', 'npm install -g eas-cli, then eas login. Run the export again once signed in.')) await corral.terminal('EAS CLI', PLATFORMS.expo.cli.install);
      return 'EAS CLI to install first';
    }
    // a .env file readable only by this user, removed right after: the values never go on a command line
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'corral-eas-')), '.env');
    const quote = v => (/[\n"\\]/.test(v) && !v.includes("'") ? "'" + v + "'" : '"' + String(v).replace(/\n/g, '\\n') + '"');
    fs.writeFileSync(file, rows.map(r => r.key + '=' + quote(String(r.value))).join('\n') + '\n', { mode: 0o600 });
    try {
      const r = await corral.exec('eas', ['env:push', '--environment', environment, '--path', file, '--force'], { cwd: dir, timeout: 180000 });
      if (r.code !== 0) throw new Error('eas env:push: ' + (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' · ') + (/log ?in|authenticat/i.test(r.stderr + r.stdout) ? ' (run eas login in a terminal)' : ''));
    } finally { fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
    return rows.length + ' variable(s) of ' + environment + ' (EXPO_PUBLIC_ in plain text, the others sensitive)';
  },
};

const pickPlatform = async (corral, target) => {
  if (target) return target;
  const p = await corral.pick(Object.entries(PLATFORMS).map(([id, x]) => ({ id, label: x.name })), { title: 'Platform' });
  return p?.id || null;
};

module.exports = {
  async platforms(_a, corral) {
    const rows = [];
    for (const [id, p] of Object.entries(PLATFORMS)) {
      const token = p.token ? !!(await corral.secrets.get(id + '.token')) : null;
      rows.push({ name: p.name, status: p.cli ? 'CLI ' + p.cli.program : token ? 'token kept' : 'not configured', state: p.cli || token ? 'ok' : 'off', detail: p.cli ? 'uses the CLI of the platform (installed if missing)' : 'API' });
    }
    return { rows };
  },
  async configure({ target, repo }, corral) {
    target = await pickPlatform(corral, target); if (!target) return;
    if (!repo) { const list = (await corral.fleet()).filter(r => r.enabled); const p = await corral.pick(list.map(r => r.name), { title: 'Repository' }); if (!p) return; repo = p.id; }
    await settings(target, repo, corral, true);
    corral.out(PLATFORMS[target].name + ' · ' + repo + ': saved (token kept by VS Code).', 'ok');
  },
  async export({ target, repo, env = 'prod' }, corral) {
    if (!repo) throw new Error('Choose a repository.');
    target = await pickPlatform(corral, target); if (!target) return;
    const s = await settings(target, repo, corral, false);
    const rows = await corral.vault.resolve(repo, env, 'To send to ' + PLATFORMS[target].name + '.');
    if (!rows.length) { corral.out('Nothing in the vault for ' + repo + ' · ' + env + '.', 'warn'); return; }
    const summary = await SEND[target](s, rows, repo, env, corral);
    corral.out(PLATFORMS[target].name + ': ' + summary, 'ok');
    return { rows: rows.map(r => ({ name: r.key, detail: (r.secret ? 'secret' : 'variable') + ' → ' + PLATFORMS[target].name, state: 'ok', status: 'sent' })) };
  },
  PLATFORMS, SEND, fill,
};
