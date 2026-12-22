'use strict';
/**
 * Open source tools of the team, read for the repositories of the fleet: errors (GlitchTip or Sentry), availability
 * (Uptime Kuma), quality gate (SonarQube), pipelines (Woodpecker CI). Addresses in the storage of the plugin, tokens in
 * the secrets of VS Code. A tool that does not answer is reported on its row: it never stops the others.
 */
const TOOLS = {
  glitchtip: {
    name: 'GlitchTip / Sentry',
    fields: [['url', 'Address (https://app.glitchtip.com, https://sentry.io or yours)', 'https://app.glitchtip.com'], ['org', 'Organization slug (in the address of the organization)'], ['project', 'Project slug ({repo} is replaced by the repository)', '{repo}']],
    token: 'Auth token (scopes project:read, project:releases)',
  },
  'uptime-kuma': {
    name: 'Uptime Kuma',
    fields: [['url', 'Address (https://status.example.com)'], ['slug', 'Slug of a status page (Status Pages, the end of its address)'], ['match', 'Monitor of a repository: name containing ({repo} is replaced)', '{repo}']],
    token: null,
  },
  sonarqube: {
    name: 'SonarQube',
    fields: [['url', 'Address (https://sonar.example.com)'], ['project', 'Project key ({repo} is replaced)', '{repo}']],
    token: 'User token (My Account, Security, Generate Tokens)',
  },
  woodpecker: {
    name: 'Woodpecker CI',
    fields: [['url', 'Address (https://ci.example.com)'], ['owner', 'Owner of the repositories (organization or user)']],
    token: 'Personal token (User settings, Personal Access Token)',
  },
};

async function settings(id, corral, ask) {
  const t = TOOLS[id];
  if (!t) throw new Error('Unknown tool: ' + id);
  const saved = (await corral.storage.get(id)) || {};
  let token = t.token ? await corral.secrets.get(id + '.token') : '';
  const complete = t.fields.every(([k, , d]) => saved[k] || d) && (!t.token || token);
  if (!ask) return complete ? { ...Object.fromEntries(t.fields.map(([k, , d]) => [k, saved[k] || d])), token } : null;
  const get = await corral.whereToGet('plugins', 'oss-tools.' + id);
  if (get?.url) await corral.offerLink(get.url, t.name + ': ' + (get.text || 'where to find the settings'));
  const out = {};
  for (const [k, label, d] of t.fields) {
    const v = await corral.input(t.name + ' · ' + label, { value: saved[k] || d || '' });
    if (v === null) throw new Error('Cancelled.');
    out[k] = v.trim().replace(/\/$/, '');
  }
  if (t.token) {
    const next = await corral.input(t.name + ' · ' + t.token + (token ? ' (empty: keep the current one)' : ''), { password: true });
    if (next === null) throw new Error('Cancelled.');
    if (next) { await corral.secrets.set(id + '.token', next.trim()); token = next.trim(); }
    if (!token) throw new Error(t.name + ': a token is needed.');
  }
  await corral.storage.set(id, out);
  return { ...out, token };
}
const fill = (s, repo) => String(s || '').replace(/\{repo\}/g, repo);
async function json(corral, url, headers = {}) {
  const r = await corral.fetchRaw(url, { headers: { accept: 'application/json', ...headers } });
  if (!r.ok) throw new Error('HTTP ' + r.status + (r.status === 401 || r.status === 403 ? ' (token or rights)' : r.status === 404 ? ' (not found: check the name)' : ''));
  return JSON.parse(r.text || 'null');
}

/** One row per tool for one repository. */
const READ = {
  async glitchtip(s, repo, corral) {
    const project = fill(s.project, repo);
    const list = await json(corral, s.url + '/api/0/projects/' + encodeURIComponent(s.org) + '/' + encodeURIComponent(project) + '/issues/?query=' + encodeURIComponent('is:unresolved') + '&limit=25', { authorization: 'Bearer ' + s.token });
    const n = Array.isArray(list) ? list.length : 0;
    const top = n ? list[0] : null;
    return { status: n ? n + (n >= 25 ? '+' : '') + ' unresolved' : 'no open issue', state: n ? 'warn' : 'ok', detail: top ? (top.title || top.culprit || '') + (top.count ? ' · ' + top.count + ' events' : '') : project };
  },
  async 'uptime-kuma'(s, repo, corral) {
    const page = await json(corral, s.url + '/api/status-page/' + encodeURIComponent(s.slug));
    const beats = await json(corral, s.url + '/api/status-page/heartbeat/' + encodeURIComponent(s.slug));
    const monitors = (page.publicGroupList || []).flatMap(g => g.monitorList || []);
    const want = fill(s.match, repo).toLowerCase();
    const mine = monitors.filter(m => String(m.name || '').toLowerCase().includes(want));
    if (!mine.length) return { status: 'no monitor', state: 'off', detail: 'no monitor named like "' + want + '" on ' + s.slug };
    const parts = mine.map(m => { const last = (beats.heartbeatList?.[m.id] || []).slice(-1)[0]; const up = beats.uptimeList?.[m.id + '_24']; return { name: m.name, up: last ? last.status === 1 : null, uptime: typeof up === 'number' ? Math.round(up * 1000) / 10 + '%' : '' }; });
    const down = parts.filter(p => p.up === false);
    return { status: down.length ? down.length + ' down' : 'up', state: down.length ? 'bad' : 'ok', detail: parts.map(p => p.name + (p.up === false ? ' down' : '') + (p.uptime ? ' ' + p.uptime + ' (24 h)' : '')).join(' · ') };
  },
  async sonarqube(s, repo, corral) {
    const key = fill(s.project, repo);
    const auth = { authorization: 'Bearer ' + s.token };
    const gate = await json(corral, s.url + '/api/qualitygates/project_status?projectKey=' + encodeURIComponent(key), auth);
    const m = await json(corral, s.url + '/api/measures/component?component=' + encodeURIComponent(key) + '&metricKeys=bugs,vulnerabilities,code_smells,coverage', auth).catch(() => null);
    const v = Object.fromEntries((m?.component?.measures || []).map(x => [x.metric, x.value]));
    const status = gate?.projectStatus?.status || 'NONE';
    return { status: 'quality gate ' + status, state: status === 'OK' ? 'ok' : status === 'ERROR' ? 'bad' : 'warn', detail: [v.bugs !== undefined ? v.bugs + ' bugs' : '', v.vulnerabilities !== undefined ? v.vulnerabilities + ' vulnerabilities' : '', v.code_smells !== undefined ? v.code_smells + ' smells' : '', v.coverage !== undefined ? v.coverage + '% coverage' : ''].filter(Boolean).join(' · ') || key };
  },
  async woodpecker(s, repo, corral) {
    const auth = { authorization: 'Bearer ' + s.token };
    const info = await json(corral, s.url + '/api/repos/lookup/' + encodeURIComponent(s.owner) + '/' + encodeURIComponent(repo), auth);
    const list = await json(corral, s.url + '/api/repos/' + info.id + '/pipelines?page=1&perPage=5', auth);
    const last = Array.isArray(list) ? list[0] : null;
    if (!last) return { status: 'no pipeline', state: 'off', detail: s.owner + '/' + repo };
    const st = last.status;
    return { status: '#' + last.number + ' ' + st, state: st === 'success' ? 'ok' : ['failure', 'error', 'killed'].includes(st) ? 'bad' : 'warn', detail: (last.event || '') + ' · ' + (last.branch || last.ref || '') + (last.message ? ' · ' + String(last.message).split('\n')[0].slice(0, 80) : '') };
  },
};

async function check(repos, only, corral) {
  const rows = [];
  const ids = only ? [only] : Object.keys(TOOLS);
  const configured = [];
  for (const id of ids) { const s = await settings(id, corral, false); if (s) configured.push([id, s]); }
  if (!configured.length) { corral.out('No tool configured: run "Configure a tool" first.', 'warn'); return { rows: ids.map(id => ({ name: TOOLS[id].name, status: 'not configured', state: 'off', detail: '' })) }; }
  for (const repo of repos) for (const [id, s] of configured) {
    try { rows.push({ name: repo + ' · ' + TOOLS[id].name, ...(await READ[id](s, repo, corral)) }); }
    catch (e) { rows.push({ name: repo + ' · ' + TOOLS[id].name, status: 'unreachable', state: 'warn', detail: e.message }); }
  }
  return { rows };
}
const repoList = async (names, corral) => {
  const list = String(names || '').split(',').map(x => x.trim()).filter(Boolean);
  return list.length ? list : (await corral.fleet()).filter(r => r.enabled).map(r => r.name);
};

module.exports = {
  async tools(_a, corral) {
    const rows = [];
    for (const [id, t] of Object.entries(TOOLS)) { const s = await settings(id, corral, false); rows.push({ name: t.name, status: s ? 'configured' : 'not configured', state: s ? 'ok' : 'off', detail: s ? s.url : '' }); }
    return { rows };
  },
  async configure({ target }, corral) {
    if (!target) { const p = await corral.pick(Object.entries(TOOLS).map(([id, t]) => ({ id, label: t.name })), { title: 'Tool' }); if (!p) return; target = p.id; }
    const s = await settings(target, corral, true);
    corral.out(TOOLS[target].name + ': saved' + (TOOLS[target].token ? ' (token kept by VS Code)' : '') + '.', 'ok');
    const fleet = (await corral.fleet()).filter(r => r.cloned);
    if (fleet[0]) { try { const r = await READ[target](s, fleet[0].name, corral); corral.out('Test with ' + fleet[0].name + ': ' + r.status + ' · ' + r.detail, r.state === 'bad' ? 'warn' : 'ok'); } catch (e) { corral.out('Test with ' + fleet[0].name + ': ' + e.message, 'warn'); } }
  },
  async repo({ repo, target }, corral) { if (!repo) throw new Error('repo is required'); return check([repo], target || null, corral); },
  async fleet({ names, target }, corral) { return check(await repoList(names, corral), target || null, corral); },
  async release({ repo, version, tag }, corral) {
    version = version || String(tag || '').replace(/^v(?=\d)/, '');
    const s = await settings('glitchtip', corral, false);
    if (!s) throw new Error('GlitchTip / Sentry is not configured.');
    if (!repo || !version) throw new Error('repo and version are required');
    const r = await corral.fetchRaw(s.url + '/api/0/organizations/' + encodeURIComponent(s.org) + '/releases/', { method: 'POST', headers: { authorization: 'Bearer ' + s.token, 'content-type': 'application/json' }, body: JSON.stringify({ version: String(version), projects: [fill(s.project, repo)] }) });
    if (!r.ok && r.status !== 208) throw new Error('GlitchTip / Sentry: HTTP ' + r.status + ' ' + String(r.text || '').slice(0, 200));
    corral.out('Release ' + version + ' declared for ' + fill(s.project, repo), 'ok');
  },
  TOOLS, READ,
};
