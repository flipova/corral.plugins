'use strict';
/**
 * Destinations of the vault besides the forge. Settings (addresses, projects) in the storage of the plugin, tokens in
 * the secrets of VS Code; the values come from the vault only after the user agrees, and go straight to the API.
 */
const TARGETS = {
  openbao: { name: 'OpenBao / HashiCorp Vault', fields: [['address', 'Address (https://bao.example.com)'], ['mount', 'KV v2 mount (secret)', 'secret'], ['path', 'Path ({repo} and {env} are replaced)', 'corral/{repo}/{env}']], token: 'Token' },
  infisical: { name: 'Infisical', fields: [['url', 'Address', 'https://app.infisical.com'], ['project', 'Project id'], ['path', 'Secret path', '/']], token: 'Access token (machine identity)' },
  woodpecker: { name: 'Woodpecker CI', fields: [['url', 'Address (https://ci.example.com)'], ['owner', 'Owner of the repositories']], token: 'Personal token' },
  coolify: { name: 'Coolify', fields: [['url', 'Address (https://coolify.example.com)'], ['app', 'Application uuid ({repo} and {env} are replaced if used)']], token: 'API token' },
};
const ENV_SLUG = { dev: 'dev', staging: 'staging', prod: 'prod' };

async function settings(target, corral, ask) {
  const t = TARGETS[target];
  if (!t) throw new Error('Unknown destination: ' + target);
  const saved = (await corral.storage.get(target)) || {};
  let token = await corral.secrets.get(target + '.token');
  if (!ask && t.fields.every(([k, , d]) => saved[k] || d) && token) return { ...Object.fromEntries(t.fields.map(([k, , d]) => [k, saved[k] || d])), token };
  const out = {};
  const get = await corral.whereToGet('plugins', 'vault-targets.' + target);
  if (get?.url) await corral.offerLink(get.url, 'Where to get the token of ' + t.name);
  for (const [k, label, d] of t.fields) {
    const v = await corral.input(t.name + ' · ' + label, { value: saved[k] || d || '' });
    if (v === null) throw new Error('Cancelled.');
    out[k] = v.trim();
  }
  const next = await corral.input(t.name + ' · ' + t.token + (token ? ' (empty: keep the current one)' : ''), { password: true });
  if (next === null) throw new Error('Cancelled.');
  if (next) { await corral.secrets.set(target + '.token', next.trim()); token = next.trim(); }
  if (!token) throw new Error(t.name + ': a token is needed.');
  await corral.storage.set(target, out);
  return { ...out, token };
}

const fill = (s, repo, env) => String(s).replace(/\{repo\}/g, repo).replace(/\{env\}/g, env);
async function call(corral, url, init, what) {
  const r = await corral.fetchRaw(url, init);
  if (!r.ok) throw new Error(what + ': HTTP ' + r.status + ' ' + String(r.text || '').slice(0, 200));
  return r.text ? (() => { try { return JSON.parse(r.text); } catch { return r.text; } })() : null;
}

const SEND = {
  async openbao(s, rows, repo, env, corral) {
    const url = s.address.replace(/\/$/, '') + '/v1/' + encodeURIComponent(s.mount) + '/data/' + fill(s.path, repo, env).split('/').map(encodeURIComponent).join('/');
    await call(corral, url, { method: 'POST', headers: { 'X-Vault-Token': s.token, 'content-type': 'application/json' }, body: JSON.stringify({ data: Object.fromEntries(rows.map(r => [r.key, r.value])) }) }, 'OpenBao');
    return rows.length + ' value(s) in ' + s.mount + '/' + fill(s.path, repo, env);
  },
  async infisical(s, rows, repo, env, corral) {
    const base = s.url.replace(/\/$/, '') + '/api/v3/secrets/raw/';
    for (const r of rows) {
      const body = JSON.stringify({ workspaceId: s.project, environment: ENV_SLUG[env], secretPath: s.path || '/', secretValue: r.value, type: 'shared' });
      const headers = { authorization: 'Bearer ' + s.token, 'content-type': 'application/json' };
      const created = await corral.fetchRaw(base + encodeURIComponent(r.key), { method: 'POST', headers, body });
      if (!created.ok) await call(corral, base + encodeURIComponent(r.key), { method: 'PATCH', headers, body }, 'Infisical ' + r.key);
    }
    return rows.length + ' secret(s) in ' + ENV_SLUG[env] + (s.path || '/');
  },
  async woodpecker(s, rows, repo, env, corral) {
    const base = s.url.replace(/\/$/, '') + '/api';
    const headers = { authorization: 'Bearer ' + s.token, 'content-type': 'application/json' };
    const info = await call(corral, base + '/repos/lookup/' + encodeURIComponent(s.owner) + '/' + encodeURIComponent(repo), { headers }, 'Woodpecker');
    const list = await call(corral, base + '/repos/' + info.id + '/secrets', { headers }, 'Woodpecker');
    for (const r of rows) {
      const name = (env === 'dev' ? '' : env + '_') + r.key.toLowerCase();
      const exists = (list || []).some(x => x.name === name);
      await call(corral, base + '/repos/' + info.id + '/secrets' + (exists ? '/' + encodeURIComponent(name) : ''), { method: exists ? 'PATCH' : 'POST', headers, body: JSON.stringify({ name, value: r.value, events: ['push', 'tag', 'deployment', 'manual'] }) }, 'Woodpecker ' + name);
    }
    return rows.length + ' secret(s) of ' + s.owner + '/' + repo;
  },
  async coolify(s, rows, repo, env, corral) {
    const url = s.url.replace(/\/$/, '') + '/api/v1/applications/' + encodeURIComponent(fill(s.app, repo, env)) + '/envs/bulk';
    await call(corral, url, { method: 'PATCH', headers: { authorization: 'Bearer ' + s.token, 'content-type': 'application/json' }, body: JSON.stringify({ data: rows.map(r => ({ key: r.key, value: r.value, is_preview: false })) }) }, 'Coolify');
    return rows.length + ' variable(s) of the application';
  },
};

module.exports = {
  async targets(_args, corral) {
    const rows = [];
    for (const [id, t] of Object.entries(TARGETS)) {
      const saved = (await corral.storage.get(id)) || {};
      const token = !!(await corral.secrets.get(id + '.token'));
      const set = Object.keys(saved).length && token;
      rows.push({ name: t.name, detail: set ? t.fields.map(([k]) => k + ' ' + saved[k]).join(' · ') : 'not configured', state: set ? 'ok' : 'off', status: set ? 'configured' : '' });
    }
    return { rows };
  },
  async configure({ target }, corral) {
    await settings(target || 'openbao', corral, true);
    corral.out(TARGETS[target || 'openbao'].name + ': saved (token kept by VS Code).', 'ok');
  },
  async export({ target, repo, env = 'prod' }, corral) {
    if (!repo) throw new Error('Choose a repository.');
    if (!target) {
      const pick = await corral.pick(Object.entries(TARGETS).map(([id, t]) => ({ id, label: t.name })), { title: 'Destination' });
      if (!pick) return; target = pick.id;
    }
    const s = await settings(target, corral, false);
    const rows = await corral.vault.resolve(repo, env, 'To send to ' + TARGETS[target].name + ' (' + (s.address || s.url) + ').');
    if (!rows.length) { corral.out('Nothing in the vault for ' + repo + ' · ' + env + '.', 'warn'); return; }
    const summary = await SEND[target](s, rows, repo, env, corral);
    corral.out(TARGETS[target].name + ': ' + summary, 'ok');
    return { rows: rows.map(r => ({ name: r.key, detail: (r.secret ? 'secret' : 'variable') + ' → ' + TARGETS[target].name, state: 'ok', status: 'sent' })) };
  },
};
