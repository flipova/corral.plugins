'use strict';
/**
 * Vault and forge: one repository at a time, the template of the vault applied to its forge.
 *
 *   the template (corral.vault-template.json)   which keys, for whom, where each one goes, and the exceptions
 *   the vault                                   the values
 *   the forge (GitHub, GitLab, Gitea, Forgejo)  gets exactly that
 *
 * Nothing is guessed: neither the pipelines nor the code are read. Corral compares the three and says the state of each
 * place (corral.forge.check); this plugin draws it and asks for the changes (corral.forge.apply), which Corral confirms
 * once, naming every key. A value never reaches the plugin.
 *
 * States of a place: ok; missing (to send); different (a variable); empty (no value in the vault); choose (one place,
 * several values); extra (out of place, or a key the template does not name: to delete); kept (an exception).
 */
/** How long, in seconds, what the forge said is enough. Corral forgets it as soon as it changes one of its keys. */
const KEPT = 600;
const PLACE = { repository: 'One value', environment: 'One per environment', both: 'Both', organization: 'Organization', vault: 'Vault only' };
const CELL = {
  ok: { text: 'in place', tone: 'ok' }, missing: { text: 'missing', tone: 'bad' }, different: { text: 'other value', tone: 'warn' }, empty: { text: 'no value', tone: 'bad' },
  choose: { text: 'to choose', tone: 'bad' }, extra: { text: 'to delete', tone: 'warn' }, kept: { text: 'exception', tone: '' },
};
const GROUP = {
  choose: 'To choose: one place, several values', describe: 'In the template, without a place', fill: 'To fill in the vault', fix: 'To bring to the template', unknown: 'Not in the template: to delete', ok: 'In place', kept: 'Exceptions: never sent nor deleted',
};
const ORDER = Object.keys(GROUP);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const need = (corral) => { if (!corral.forge?.apply) throw new Error('Vault and forge 5 needs a newer Corral, where the template of the vault decides: update the extension.'); };
const ago = (at) => { const m = Math.floor((Date.now() - Date.parse(at)) / 60000); return !(m >= 1) ? 'just now' : `${m} min ago`; };

/** What one key waits for, the first thing that counts. */
function groupOf(r) {
  if (r.kept) return 'kept';
  if (!r.expected) return 'unknown';
  if (!r.place) return 'describe';
  const has = (s) => r.cells.some((c) => c.state === s);
  if (has('choose')) return 'choose';
  if (r.cells.some((c) => c.state === 'empty' && (!r.optional || c.there))) return 'fill';
  return ['missing', 'different', 'extra'].some(has) ? 'fix' : 'ok';
}
const waiting = (r) => ['fix', 'unknown'].includes(groupOf(r)) || (!r.kept && r.cells.some((c) => ['missing', 'different'].includes(c.state)));

/** The line of one key: where the template puts it, what stands at each place, what can be done. */
function line(r, { repo, envs, url }) {
  const group = groupOf(r), at = (c) => c.environment || c.level, cells = {};
  for (const c of r.cells) {
    const s = c.state === 'empty' && r.optional && !c.there ? { text: 'optional', tone: '' } : CELL[c.state];
    const sub = [c.state === 'empty' && c.there ? 'on the forge, not in the vault' : '', c.kind !== r.kind ? `as a ${c.kind}` : '', c.there ? String(c.updated).slice(0, 10) : ''].filter(Boolean).join(' · ');
    // two things at one place (a secret and a variable of the same name): what is wrong is shown
    if (!cells[at(c)] || c.state === 'extra') cells[at(c)] = { ...s, sub };
  }
  const known = ['repository', 'organization', ...envs.map((e) => e.forge)], others = Object.keys(cells).filter((k) => !known.includes(k)).map((k) => `${k}: ${cells[k].text}`);
  const names = envs.map((e) => e.id), args = { repo, key: r.key }, actions = [];
  const open = r.expected && r.place && r.place !== 'vault' ? [...new Set(r.cells.filter((c) => c.state === 'empty').flatMap((c) => (c.env ? [c.env] : names)))] : [];
  if (r.expected && !['ok'].includes(group) && waiting(r)) actions.push({ label: 'Bring to the template', icon: 'upload', command: 'apply', args });
  if (open.length) actions.push({ label: 'Fill', icon: 'edit', command: 'fill', args: { ...args, scope: r.scope, envs: open.join(','), secret: r.kind === 'secret' ? '1' : '' }, confirm: `${r.key} · ${r.scope}: written into the vault by Corral; a field left empty is not touched.${r.note ? ` ${r.note}` : ''}`,
    fields: open.map((e) => ({ id: `value-${e}`, label: `${r.key} (${e})`, type: r.kind === 'secret' ? 'password' : 'text' })) });
  if (r.expected) actions.push({ label: group === 'choose' ? 'Choose the value' : 'Change its place', icon: 'config', ...(['choose', 'describe'].includes(group) ? { text: true } : {}), command: 'place', args, confirm: `${r.key}: written in the template of the vault${r.scope === 'shared' ? ', for every repository that receives it' : ''}.`,
    fields: [{ id: 'place', label: 'Place', type: 'select', value: r.place || 'environment', options: [{ value: 'repository', label: 'One value for the repository: every job reads it' }, { value: 'environment', label: `One per environment (${envs.map((e) => e.forge).join(', ')}): the deliveries read it` }, { value: 'both', label: 'Both: one for the checks, one per environment' }, ...(r.scope === 'shared' ? [{ value: 'organization', label: 'Organization: one value for the repositories that share it' }] : []), { value: 'vault', label: 'Vault only: never on the forge' }] },
      { id: 'from', label: 'Whose value the repository gets', type: 'select', value: r.from || '', options: [{ value: '', label: 'the same everywhere' }, ...names.map((e) => ({ value: e, label: e }))] }] });
  if (group === 'unknown') {
    const each = r.cells.some((c) => c.level === 'environment');
    actions.push({ label: 'Delete from the forge', icon: 'trash', command: 'apply', args },
      { label: 'Add to the template', icon: 'plus', command: 'expect', args: { ...args, secret: r.kind === 'secret' ? '1' : '' }, confirm: `${r.key} is kept on the forge and expected from now on. ${r.inVault ? 'The vault has it.' : r.kind === 'variable' ? 'Its value is copied into the vault.' : 'A forge never gives a secret back: fill it in the vault next.'}`,
        fields: [{ id: 'place', label: 'Place', type: 'select', value: each ? 'environment' : 'repository', options: ['repository', 'environment', 'both', 'vault'].map((v) => ({ value: v, label: PLACE[v] })) }] },
      { label: 'Add to the exceptions', icon: 'shield', command: 'keep', args });
  }
  if (group === 'kept') actions.push({ label: 'Take off the exceptions', icon: 'x', command: 'keep', args: { ...args, on: 'no', rule: r.kept.rule }, confirm: `${r.kept.rule}: out of the exceptions, for every repository. Its keys are then to delete, or to add to the template.` });
  const tone = ['bad', 'warn', 'ok'].find((t) => Object.values(cells).some((c) => c.tone === t)) || '';
  return { group, id: r.key, tone, url, urlTitle: 'Secrets and variables on the forge', actions, facets: { group: GROUP[group], state: [...new Set(r.cells.map((c) => c.state))], kind: r.kind },
    cells: { key: { text: r.key, mono: true, sub: [r.kind, r.scope === 'shared' ? 'shared' : ''].filter(Boolean).join(' · ') }, goes: { text: r.kept ? 'Exception' : r.expected ? PLACE[r.place] || 'not said' : 'Not in the template', tone: r.kept ? '' : r.expected && r.place ? 'ok' : 'warn', sub: [r.kept?.why, r.from ? `repository: value of ${r.from}` : '', ...others].filter(Boolean).join(' · ') }, ...Object.fromEntries(known.map((k) => [k, cells[k] || ''])) } };
}

/** The view of the repository chosen. state: what corral.forge.check said; null before it is read. */
function draw({ repo, repos, envs, info, state, said = '', failed = '' }) {
  const lines = (state?.rows || []).map((r) => line(r, { repo, envs, url: info?.settings })).sort((a, b) => ORDER.indexOf(a.group) - ORDER.indexOf(b.group) || a.id.localeCompare(b.id));
  const count = (g) => lines.filter((l) => l.group === g).length, partial = !!state?.problems?.length, ready = !!state?.governed && !partial;
  const todo = [[count('choose'), 'to choose'], [count('describe'), 'without a place'], [count('fill'), 'to fill'], [count('fix'), 'to bring to the template'], [count('unknown'), 'not in the template']].filter(([n]) => n).map(([n, w]) => `${n} ${w}`).join(', ');
  const org = lines.some((l) => l.cells.organization) || state?.org?.allowed, places = [...(org ? [{ id: 'organization', label: state?.kind === 'gitlab' ? 'Group' : 'Organization' }] : []), { id: 'repository', label: 'Repository' }, ...envs.map((e) => ({ id: e.forge, label: e.forge, env: true }))];
  const list = { label: repo ? `Repository: ${repo}` : 'Choose a repository', icon: 'repo', kind: repo ? '' : 'primary', inline: true, command: 'check', args: {}, fields: [{ id: 'repo', label: 'Repository', type: 'select', value: repo || '', options: [...(repo ? [] : [{ value: '', label: 'Choose a repository…' }]), ...repos.map((x) => ({ value: x, label: x }))] }] };
  return { view: {
    kind: 'table', title: 'Vault and forge', icon: 'lock', viewKey: 'template', repo: repo || '', select: true, selectionScope: 'visible', group: 'group',
    notes: [said, state?.governed ? `read ${ago(state.at)}` : '', state?.governed ? todo || 'the forge follows the template' : ''].filter(Boolean),
    problems: [failed, ...(partial ? ['The forge was not read completely: nothing can be changed.', ...state.problems] : [])].filter(Boolean).slice(0, 6),
    filters: [{ id: 'state', label: 'State', options: Object.entries(CELL).map(([value, c]) => ({ value, label: c.text })) }, { id: 'kind', label: 'Kind', options: ['secret', 'variable'].map((x) => ({ value: x, label: x })) }],
    columns: [{ id: 'key', label: 'Key', width: 25 }, { id: 'goes', label: 'The template says', width: 21 }, ...places.map((c) => ({ ...c, width: Math.floor(54 / places.length) }))],
    rows: lines.map(({ group, ...l }) => (partial ? { ...l, actions: [] } : l)),
    empty: !repos.length ? 'No cloned repository in the fleet.' : !repo ? 'Choose a repository: only that one is read.' : failed ? 'Not read.' : !state ? `Reading ${repo}…` : !state.governed ? 'The template of the vault does not say where the keys go yet.' : 'The template names no key for this repository, and its forge has none.',
    actions: [
      ...(repos.length ? [list] : []),
      ...(state && !state.governed ? [{ label: 'Write the places', icon: 'wand', kind: 'primary', command: 'describe', args: { repo }, title: 'Once, from what the pipelines of the cloned repositories read. The file is then yours: it decides.' }] : []),
      ...(ready ? [
        { label: 'Bring to the template', icon: 'upload', kind: 'primary', command: 'apply', args: { repo }, title: 'What is missing or different is sent from the vault, the secrets are sent again, what is out of place or not in the template is deleted. Exceptions are not touched. One confirmation names everything.' },
        { label: 'Bring the selection', icon: 'upload', command: 'apply', args: { repo }, selection: true, title: 'The same, for the ticked keys only.' },
        { label: 'Add to the exceptions', icon: 'shield', command: 'keep', args: { repo }, selection: true, title: 'The ticked keys that the template does not name: never sent nor deleted, in every repository.' },
      ] : []),
      ...(repo ? [{ label: 'Read again', icon: 'refresh', command: 'check', args: { repo, fresh: 'yes' }, title: `Reads ${repo} on its forge now; otherwise what it said is kept ten minutes.` }] : []),
      ...(ready ? [{ label: 'Rebuild everything', icon: 'trash', kind: 'danger', command: 'reset', args: { repo }, title: 'Everything on the forge but the exceptions is deleted, then sent again from the vault. Corral names what would be lost and asks for the name of the repository.' }] : []),
    ],
    foot: 'The template of the vault (corral.vault-template.json) says which keys this repository has, where each one goes and what is an exception. The vault has the values. The forge gets exactly that. No value: the vault has none for this place; it is left as it is. To delete: a copy out of place, or a key the template does not name: add it to the template, or to the exceptions, to keep it. A forge never lets a secret be read back: « in place » says that it is there, and bringing to the template sends it again. The organization is never cleaned from here.',
  } };
}

module.exports = {
  groupOf, line, draw,

  /** The repository given, else the last one shown, else the only one. Nothing else is read. */
  async check({ repo = '', fresh = '', said = '' } = {}, corral) {
    need(corral);
    const [fleet, last, environments] = await Promise.all([corral.fleet().then((l) => l.filter((r) => r.cloned && r.enabled !== false).map((r) => r.name)), corral.storage.get('last'), corral.vault.environments()]);
    const one = repo ? fleet.find((n) => n === repo) : fleet.includes(last?.repo) ? last.repo : fleet.length === 1 ? fleet[0] : '';
    if (repo && !one) await corral.out(`${repo}: not a cloned repository of the fleet.`, 'warn');
    const base = { repo: one || '', repos: [...fleet].sort((a, b) => a.localeCompare(b)), envs: environments.filter((e) => e.forge), said: typeof said === 'string' ? said : '' };
    if (!one) return draw(base);
    await corral.storage.set('last', { repo: one });
    // only what takes time is announced: the forge already read answers at once
    const slow = setTimeout(() => { corral.show?.({ ...draw(base).view, line: `reading ${one}` }).catch(() => {}); }, 300);
    try {
      const [info, state] = await Promise.all([corral.forge.info(one), corral.forge.check(one, { maxAge: fresh ? 0 : KEPT })]);
      return draw({ ...base, info, state });
    } catch (e) { return draw({ ...base, failed: `${one}: ${e.message}` }); } finally { clearTimeout(slow); }
  },

  /** The forge brought to the template: everything, the ticked keys, or one. Corral names each change and asks once. */
  async apply({ repo, key = '', ids = '', reset = false }, corral) {
    need(corral);
    const keys = key ? [key] : String(ids).split(',').filter(Boolean);
    if (!repo) throw new Error('Choose a repository first.');
    const r = await corral.forge.apply(repo, { keys, reset: reset === true });
    const why = new Map(); for (const f of r.failed || []) why.set(f.why, [...(why.get(f.why) || []), `${f.key} (${f.environment || f.level})`]);
    for (const [reason, list] of why) await corral.out(`Refused by the forge, ${reason}: ${list.join(', ')}`, 'bad');
    if (r.fill?.length) await corral.out(`Left as they are, no value in the vault: ${r.fill.join(', ')}`, 'warn');
    if (r.choose?.length) await corral.out(`Left as they are, several values for one place: ${r.choose.join(', ')}`, 'warn');
    if (r.describe?.length) await corral.out(`Left as they are, the template gives no place: ${r.describe.join(', ')}`, 'warn');
    const said = r.refused ? 'nothing was changed' : r.nothing ? 'nothing to change' : `${r.sent.length} sent, ${r.removed.length} deleted${r.failed.length ? `, ${r.failed.length} refused` : ''}`;
    return module.exports.check({ repo, said }, corral);
  },

  /** Everything but the exceptions deleted, then sent again from the vault. */
  async reset({ repo }, corral) { return module.exports.apply({ repo, reset: true }, corral); },

  /** The place of a key, written in the template. */
  async place({ repo, key, place = '', from = '' }, corral) {
    need(corral);
    const done = await corral.vault.place(repo, key, place, ['repository', 'both', 'organization'].includes(place) ? from : '');
    return module.exports.check({ repo, said: done ? `${key}: written in the template` : '' }, corral);
  },

  /** Exceptions: keys set on the forge itself. The ticked ones that the template names are left out. */
  async keep({ repo, key = '', ids = '', on = 'yes', rule = '' }, corral) {
    need(corral);
    let keys = on === 'no' ? [rule || key] : key ? [key] : String(ids).split(',').filter(Boolean);
    if (on !== 'no') {
      const rows = (await corral.forge.check(repo, { maxAge: KEPT })).rows || [], named = keys.filter((k) => rows.find((r) => r.key === k)?.expected);
      if (named.length) await corral.out(`In the template, not an exception: ${named.join(', ')}`, 'warn');
      keys = keys.filter((k) => !named.includes(k));
    }
    const done = keys.length && await corral.vault.keep(keys, { on: on !== 'no' });
    return module.exports.check({ repo, said: done ? `${keys.length} ${on === 'no' ? 'out of' : 'added to'} the exceptions` : '' }, corral);
  },

  /** A key of the forge added to the template; the value of a variable goes into the vault, where it has none. */
  async expect({ repo, key, place = 'environment', secret = '' }, corral) {
    need(corral);
    if (!NAME.test(key || '')) throw new Error('A key.');
    const envs = (await corral.vault.environments()).filter((e) => e.forge), copies = ((await corral.forge.keys(repo, { maxAge: KEPT })).keys || []).filter((k) => k.key === key && k.level !== 'organization');
    const own = envs.filter((e) => copies.some((c) => c.environment === e.forge)), used = own.length ? own : envs;
    if (!await corral.vault.expect(repo, [{ key, secret: secret === '1', place, envs: used.map((e) => e.id), ...(['repository', 'both'].includes(place) && used.length > 1 ? { from: used.at(-1).id } : {}) }])) return module.exports.check({ repo }, corral);
    const entries = used.map((e) => ({ scope: repo, key, env: e.id, secret: secret === '1', value: secret === '1' ? '' : String((copies.find((c) => c.environment === e.forge) || copies.find((c) => c.level === 'repository') || {}).value ?? '') }));
    await corral.vault.fill(entries).catch((e) => corral.out(e.message, 'warn'));
    return module.exports.check({ repo, said: `${key}: in the template` }, corral);
  },

  /** Values typed for one key, written into the vault where it has none. */
  async fill({ repo, scope, key, envs = '', secret = '', ...typed }, corral) {
    need(corral);
    const entries = String(envs).split(',').map((env) => ({ scope: scope || repo, key, env, value: String(typed[`value-${env}`] || '').trim(), secret: secret === '1' })).filter((e) => e.value);
    if (!NAME.test(key || '') || !entries.length) throw new Error('A key and at least one value.');
    const r = await corral.vault.fill(entries);
    return module.exports.check({ repo, said: `${key}: ${r.set?.length || 0} written into the vault` }, corral);
  },

  /** The places a template does not give yet, once. */
  async describe({ repo = '' } = {}, corral) {
    need(corral);
    const r = await corral.vault.describe();
    return module.exports.check({ repo, said: r.described ? `${r.described} keys described: read corral.vault-template.json` : '' }, corral);
  },
};
