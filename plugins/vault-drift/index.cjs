'use strict';
/**
 * Vault and forge: the template, the vault and the forge on one screen, from the same reading.
 *
 *   every repository   what the vault holds of what the template expects, per environment (the forge is not read)
 *   one repository     a line per key: its place, its value in the vault, its state on the forge, and what to do
 *
 *   the template (corral.vault-template.json)   which keys, for whom, where each one goes, and the exceptions
 *   the vault                                   the values
 *   the forge (GitHub, GitLab, Gitea, Forgejo)  gets exactly that
 *
 * The repositories are read only on request (Complete the template), to add the keys they ask for. Corral compares the
 * three and says the state of each place (corral.forge.check, which the release flow reads too: both always agree); this
 * plugin draws it and asks for the changes, which Corral confirms, naming every key. A value never reaches the plugin.
 *
 * States of a place: ok; missing (to send); different (a variable); empty (no value in the vault); choose (one place,
 * several values); extra (out of place, or a key the template does not name: to delete); kept (an exception); none (left
 * undefined on purpose in the vault: nothing is asked there).
 */
const T = require('./template.cjs');

/** How long, in seconds, what the forge said is enough. Corral forgets it as soon as it changes one of its keys. */
const KEPT = 600;
const PLACE = { repository: 'One value', environment: 'One per environment', both: 'Both', organization: 'Organization', vault: 'Vault only' };
const CELL = {
  ok: { text: 'in place', tone: 'ok' }, missing: { text: 'missing', tone: 'bad' }, different: { text: 'other value', tone: 'warn' }, empty: { text: 'no value', tone: 'bad' },
  held: { text: 'in the vault', tone: 'ok' }, choose: { text: 'to choose', tone: 'bad' }, extra: { text: 'to delete', tone: 'warn' }, none: { text: 'undefined', tone: '' }, kept: { text: 'exception', tone: '' },
};
const GROUP = {
  choose: 'To choose: one place, several values', describe: 'In the template, without a place', fill: 'To fill in the vault', fix: 'To bring to the template', unknown: 'Not in the template: to delete', ok: 'In place', spare: 'Can stay empty, without a value', kept: 'Exceptions: never sent nor deleted',
};
const ORDER = Object.keys(GROUP);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const need = (corral) => { if (!corral.forge?.apply) throw new Error('This plugin needs a newer Corral, where the template of the vault decides: update the extension.'); };
const ago = (at) => { const m = Math.floor((Date.now() - Date.parse(at)) / 60000); return !(m >= 1) ? 'just now' : `${m} min ago`; };

/**
 * The lines of a repository: those Corral compared with the forge, and the keys that never go there (vault only, or an
 * environment without a forge). `locals`: the state of the key in the vault for each environment the forge does not have.
 */
function rowsOf(rows, keys, inventory, repo, envs) {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const undef = (e, env) => T.undefinedIn(inventory, repo, e.key, env);
  const cell = (e, env, level) => ({ level, environment: '', env, state: T.inVault(inventory, repo, e.key, env) ? 'held' : undef(e, env) ? 'none' : 'empty', there: false, updated: '', kind: e.secret ? 'secret' : 'variable' });
  for (const e of keys) {
    const r = byKey.get(e.key) || { key: e.key, kind: e.secret ? 'secret' : 'variable', expected: true, scope: e.scope, place: e.place, from: '', optional: e.optional, note: e.note, url: e.url, kept: null, inVault: true, cells: [] };
    // a key kept in the vault only: its environments are shown all the same, as the state of the vault
    const vaultOnly = e.place === 'vault' ? e.envs.filter((x) => envs.find((v) => v.id === x)?.forge).map((x) => cell(e, x, `vault:${x}`)) : [];
    // Corral keeps no place for what is undefined on purpose: it is said all the same, where nothing else stands
const off = e.envs.filter((x) => undef(e, x)), forges = off.map((x) => [x, envs.find((v) => v.id === x)?.forge]).filter(([, at]) => at);
    const none = ['environment', 'both'].includes(e.place) ? forges.filter(([, at]) => !r.cells.some((c) => c.environment === at)).map(([x, at]) => ({ ...cell(e, x, 'environment'), environment: at }))
      : forges.length && ['repository', 'organization'].includes(e.place) && !r.cells.length ? [cell(e, forges[0][0], e.place)] : [];
    byKey.set(e.key, { ...r, none: off, cells: [...r.cells, ...vaultOnly, ...none], locals: e.envs.filter((x) => !envs.find((v) => v.id === x)?.forge).map((x) => cell(e, x, `local:${x}`)) });
  }
  return [...byKey.values()];
}

/** What one key waits for, the first thing that counts. */
function groupOf(r) {
  if (r.kept) return 'kept';
  if (!r.expected) return 'unknown';
  if (!r.place) return 'describe';
  const has = (s) => r.cells.some((c) => c.state === s);
  if (has('choose')) return 'choose';
  if (r.cells.some((c) => c.state === 'empty' && (!r.optional || c.there))) return 'fill';
  if (['missing', 'different', 'extra'].some(has)) return 'fix';
  return r.optional && r.cells.length && r.cells.every((c) => c.state === 'empty') ? 'spare' : 'ok';
}
const waiting = (r) => ['fix', 'unknown'].includes(groupOf(r)) || (!r.kept && r.cells.some((c) => ['missing', 'different'].includes(c.state)));

/** The start of a note: the whole of it is in the form. */
const short = (text = '') => (text.length > 90 ? `${text.slice(0, 88).replace(/\s+\S*$/, '')}…` : text);

/** The line of one key: where the template puts it, what stands at each place, what can be done. */
function line(r, { repo, envs, url, filled = [] }) {
  const all = envs, group = groupOf(r), forgeOf = (id) => all.find((e) => e.id === id)?.forge || id, cells = {};
  const at = (c) => c.environment || (/^(vault|local):/.test(c.level) ? forgeOf(c.env) : c.level);
  envs = all.filter((e) => e.forge);
  for (const c of [...r.cells, ...(r.locals || [])]) {
    const s = c.state === 'empty' && r.optional && !c.there ? { text: 'optional', tone: '' } : CELL[c.state];
    const sub = [c.state === 'empty' && c.there ? 'on the forge, not in the vault' : '', c.kind !== r.kind ? `as a ${c.kind}` : '', c.there ? String(c.updated).slice(0, 10) : ''].filter(Boolean).join(' · ');
    // two things at one place (a secret and a variable of the same name): what is wrong is shown
    if (!cells[at(c)] || c.state === 'extra') cells[at(c)] = { ...s, sub };
  }
  const known = ['repository', 'organization', ...all.map((e) => e.forge || e.id)], others = Object.keys(cells).filter((k) => !known.includes(k)).map((k) => `${k}: ${cells[k].text}`);
  const names = envs.map((e) => e.id), args = { repo, key: r.key }, actions = [];
  const open = r.expected ? [...new Set([...r.cells, ...(r.locals || [])].filter((c) => c.state === 'empty').flatMap((c) => (c.env ? [c.env] : names.filter((e) => !(r.none || []).includes(e)))))] : [];
  if (r.expected && !['ok', 'spare'].includes(group) && waiting(r)) actions.push({ label: 'Bring to the template', icon: 'upload', command: 'apply', args });
  const sources = open.length ? T.sourcesFor(r.key, filled, all.map((x) => x.id)) : [];
  if (open.length) actions.push({ label: 'Fill', icon: 'edit', command: 'fill', args: { ...args, scope: r.scope, envs: open.join(','), secret: r.kind === 'secret' ? '1' : '' }, confirm: `${r.key} · ${r.scope}: written into the vault by Corral; a field left empty is not touched.${r.note ? ` ${r.note}` : ''}`,
    fields: open.flatMap((e) => [
      ...(sources.length ? [{ id: `from-${e}`, label: `${e}: copy from the vault`, type: 'picker', value: '', options: [{ value: '', label: 'Type the value below' }, ...sources] }] : []),
      { id: `value-${e}`, label: `${r.key} (${e})`, type: r.kind === 'secret' ? 'password' : 'text' }]) });
  if (open.length) actions.push({ label: 'Leave undefined', icon: 'x', command: 'undefine', args: { ...args, scope: r.scope, envs: open.join(','), secret: r.kind === 'secret' ? '1' : '' }, title: `No value on purpose in ${open.join(', ')}: written in the vault, asked by nobody any more, here and before a release. A value given later takes the mark away.` });
  if (r.none?.length) actions.push({ label: 'Expect a value again', icon: 'refresh', command: 'undefine', args: { ...args, scope: r.scope, envs: r.none.join(','), on: 'no' }, title: `${r.none.join(', ')}: to fill again.` });
  // a key nobody waits for: said once, for this screen and for the release flow
  if (r.expected && (r.optional || open.length)) actions.push({ label: r.optional ? 'Make it required' : 'Can stay empty', icon: r.optional ? 'lock' : 'minus', command: 'optional', args: { ...args, scope: r.scope, on: r.optional ? 'no' : 'yes' }, confirm: `${r.key}: ${r.optional ? 'asked for when it has no value' : 'nothing is asked any more when it has no value'}, here and before a release. Written in the template${r.scope === 'shared' ? ', for every repository that receives it' : ''}.` });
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
  return { group, id: r.key, tone, url: open.length && r.url ? r.url : url, urlTitle: open.length && r.url ? 'Where to find it' : 'Secrets and variables on the forge', actions, facets: { group: GROUP[group], state: [...new Set(r.cells.map((c) => c.state))], kind: r.kind },
    cells: { key: { text: r.key, mono: true, sub: [r.kind, r.scope === 'shared' ? 'shared' : '', open.length ? short(r.note) : ''].filter(Boolean).join(' · ') }, goes: { text: r.kept ? 'Exception' : r.expected ? PLACE[r.place] || 'not said' : 'Not in the template', tone: r.kept ? '' : r.expected && r.place ? 'ok' : 'warn', sub: [r.kept?.why, r.from ? `repository: value of ${r.from}` : '', ...others].filter(Boolean).join(' · ') }, ...Object.fromEntries(known.map((k) => [k, cells[k] || ''])) } };
}

const picker = (repo, repos) => ({ label: repo ? `Repository: ${repo}` : 'Every repository', icon: 'folder', inline: true, command: 'check', args: {}, fields: [{ id: 'repo', label: 'Repository', type: 'select', value: repo || '', options: [{ value: '', label: 'Every repository' }, ...repos.map((x) => ({ value: x, label: x }))] }] });
const complete = (repo) => ({ label: 'Complete the template', icon: 'refresh', command: 'scan', args: repo ? { repo } : {}, title: 'Reads ENVIRONMENT.md and ci/ci.yml, adds the keys they ask for, gives them a place and declares them in the vault, to fill. Nothing is removed, no value is replaced.' });

/** Every repository: what the vault holds of what the template expects. inventory null: the vault was not opened. */
function overview({ repos, envs, template, inventory, said = '', failed = '' }) {
  const ids = envs.map((e) => e.id);
  const rows = !inventory ? [] : repos.map((repo) => {
    const keys = T.keysOf(template, repo, ids), cells = {}; let waits = 0;
    for (const env of ids) {
      const mine = keys.filter((k) => k.envs.includes(env)), none = mine.filter((k) => T.undefinedIn(inventory, repo, k.key, env)), lacks = mine.filter((k) => !none.includes(k) && !T.inVault(inventory, repo, k.key, env)), must = lacks.filter((k) => !k.optional);
      waits += envs.find((e) => e.id === env).forge ? must.length : 0;
      cells[env] = !mine.length ? '' : must.length ? { text: `${must.length} to fill`, tone: 'warn', sub: must.slice(0, 3).map((k) => k.key).join(', ') + (must.length > 3 ? '…' : '') } : { text: 'complete', tone: 'ok', sub: [lacks.length ? `${lacks.length} optional without a value` : '', none.length ? `${none.length} undefined on purpose` : ''].filter(Boolean).join(', ') };
    }
    return { id: repo, tone: waits ? 'warn' : 'ok', facets: { state: [waits ? 'fill' : 'ok'] }, actions: [{ label: 'Open', icon: 'eye', text: true, command: 'check', args: { repo } }], cells: { repo: { text: repo, sub: `${keys.length} ${keys.length === 1 ? 'key' : 'keys'}` }, ...cells } };
  }).sort((a, b) => (a.tone === b.tone ? a.id.localeCompare(b.id) : a.tone === 'warn' ? -1 : 1));
  const waiting = rows.filter((r) => r.tone === 'warn').length;
  return { view: {
    kind: 'table', title: 'Vault and forge', icon: 'lock', viewKey: 'overview', repo: '', select: true, selectionScope: 'visible',
    notes: [said, inventory ? (waiting ? `${waiting} of ${rows.length} repositories have values to fill` : 'the vault has every value the template expects') : ''].filter(Boolean), problems: [failed].filter(Boolean),
    filters: [{ id: 'state', label: 'State', options: [{ value: 'fill', label: 'to fill' }, { value: 'ok', label: 'complete' }] }],
    columns: [{ id: 'repo', label: 'Repository' }, ...ids.map((e) => ({ id: e, label: e, env: true }))], rows,
    empty: !repos.length ? 'No cloned repository in the fleet.' : 'The vault was not read: nothing is said about its values.',
    actions: [picker('', repos), { label: inventory ? 'Read again' : 'Open the vault', icon: 'refresh', ...(inventory ? {} : { kind: 'primary' }), command: 'check', args: {} },
      ...(inventory ? [complete(''), { label: 'Bring the selection to the template', icon: 'upload', command: 'align', selection: true, title: 'For each ticked repository: what its forge lacks is sent from the vault, what is out of place is deleted. Corral confirms each repository, naming the keys.' }] : [])],
    foot: 'What the vault holds of what the template (corral.vault-template.json) expects. The forge is not read here: open a repository to see what is published. Before a release, the release flow makes the same reading.',
  } };
}

/** The view of the repository chosen. state: what corral.forge.check said; null before it is read. */
function draw({ repo, repos, envs, info, state, keys = [], inventory = [], said = '', failed = '' }) {
  const all = envs, filled = T.filledOf(inventory); envs = all.filter((e) => e.forge);
  const lines = (state?.governed ? rowsOf(state.rows || [], keys, inventory, repo, all) : []).map((r) => line(r, { repo, envs: all, url: info?.settings, filled })).sort((a, b) => ORDER.indexOf(a.group) - ORDER.indexOf(b.group) || a.id.localeCompare(b.id));
  const count = (g) => lines.filter((l) => l.group === g).length, partial = !!state?.problems?.length, ready = !!state?.governed && !partial;
  const todo = [[count('choose'), 'to choose'], [count('describe'), 'without a place'], [count('fill'), 'to fill'], [count('fix'), 'to bring to the template'], [count('unknown'), 'not in the template']].filter(([n]) => n).map(([n, w]) => `${n} ${w}`).join(', ');
  const org = lines.some((l) => l.cells.organization) || state?.org?.allowed, places = [...(org ? [{ id: 'organization', label: state?.kind === 'gitlab' ? 'Group' : 'Organization' }] : []), { id: 'repository', label: 'Repository' }, ...envs.map((e) => ({ id: e.forge, label: e.forge, env: true })), ...all.filter((e) => !e.forge).map((e) => ({ id: e.id, label: e.id, env: true }))];
  const copyable = [...new Map(filled.map((x) => [`${x.scope}|${x.key}`, x])).values()].sort((a, b) => a.key.localeCompare(b.key) || a.scope.localeCompare(b.scope));
  const list = picker(repo, repos);
  return { view: {
    kind: 'table', title: 'Vault and forge', icon: 'lock', viewKey: 'template', repo: repo || '', select: true, selectionScope: 'visible', group: 'group',
    notes: [said, state?.governed ? `read ${ago(state.at)}` : '', state?.governed ? todo || 'the forge follows the template' : ''].filter(Boolean),
    problems: [failed, ...(partial ? ['The forge was not read completely: nothing can be changed.', ...state.problems] : [])].filter(Boolean).slice(0, 6),
    filters: [{ id: 'state', label: 'State', options: Object.entries(CELL).map(([value, c]) => ({ value, label: c.text })) }, { id: 'kind', label: 'Kind', options: ['secret', 'variable'].map((x) => ({ value: x, label: x })) }],
    columns: [{ id: 'key', label: 'Key', width: 25 }, { id: 'goes', label: 'The template says', width: 21 }, ...places.map((c) => ({ ...c, width: Math.floor(54 / places.length) }))],
    rows: lines.map(({ group, ...l }) => (partial ? { ...l, actions: [] } : l)),
    empty: failed ? 'Not read.' : !state ? `Reading ${repo}…` : !state.governed ? 'The template of the vault does not say where the keys go yet.' : 'The template names no key for this repository, and its forge has none.',
    actions: [
      list,
      ...(state && !state.governed ? [{ label: 'Write the places', icon: 'wand', kind: 'primary', command: 'describe', args: { repo }, title: 'Once, from what the pipelines of the cloned repositories read. The file is then yours: it decides.' }] : []),
      ...(ready ? [
        { label: 'Bring to the template', icon: 'upload', kind: 'primary', command: 'apply', args: { repo }, title: 'What is missing or different is sent from the vault, the secrets are sent again, what is out of place or not in the template is deleted. Exceptions are not touched. One confirmation names everything.' },
        { label: 'Bring the selection', icon: 'upload', command: 'apply', args: { repo }, selection: true, title: 'The same, for the ticked keys only.' },
        { label: 'Add to the exceptions', icon: 'shield', command: 'keep', args: { repo }, selection: true, title: 'The ticked keys that the template does not name: never sent nor deleted, in every repository.' },
      ] : []),
      ...(state?.governed && copyable.length ? [{ label: 'Copy into the selection', icon: 'copy', command: 'copy', args: { repo }, selection: true, title: 'The value of one key of the vault, environment by environment, into every ticked line that has none.', confirm: 'Each ticked line takes, in each of its environments, the value of the chosen key in the same environment. A value already there is kept.',
        fields: [{ id: 'source', label: 'Copy from', type: 'picker', value: '', placeholder: 'Choose a key of the vault', options: copyable.map((x) => ({ value: `${x.scope}|${x.key}`, label: x.key, path: [x.scope] })) }] }] : []),
      ...(state?.governed ? [{ label: 'Leave the selection undefined', icon: 'x', command: 'undefine', args: { repo }, selection: true, title: 'The ticked keys have no value on purpose in the environments where the vault has none: nobody asks for them any more.' }] : []),
      ...(state ? [complete(repo)] : []),
      ...(repo ? [{ label: 'Read again', icon: 'refresh', command: 'check', args: { repo, fresh: 'yes' }, title: `Reads ${repo} on its forge now; otherwise what it said is kept ten minutes.` }] : []),
      ...(ready ? [{ label: 'Rebuild everything', icon: 'trash', kind: 'danger', command: 'reset', args: { repo }, title: 'Everything on the forge but the exceptions is deleted, then sent again from the vault. Corral names what would be lost and asks for the name of the repository.' }] : []),
    ],
    foot: 'The template of the vault (corral.vault-template.json) says which keys this repository has, where each one goes and what is an exception. The vault has the values. The forge gets exactly that. No value: the vault has none for this place; it is left as it is. To delete: a copy out of place, or a key the template does not name: add it to the template, or to the exceptions, to keep it. A forge never lets a secret be read back: « in place » says that it is there, and bringing to the template sends it again. The organization is never cleaned from here. « In the vault »: a key that never goes to the forge.',
  } };
}

const outcome = (r) => (r.refused ? 'nothing was changed' : r.nothing ? 'nothing to change' : `${r.sent.length} sent, ${r.removed.length} deleted${r.failed.length ? `, ${r.failed.length} refused` : ''}`);
/** What was left aside, and why. */
async function explain(r, corral) {
  const why = new Map(); for (const f of r.failed || []) why.set(f.why, [...(why.get(f.why) || []), `${f.key} (${f.environment || f.level})`]);
  for (const [reason, list] of why) await corral.out(`Refused by the forge, ${reason}: ${list.join(', ')}`, 'bad');
  if (r.fill?.length) await corral.out(`Left as they are, no value in the vault: ${r.fill.join(', ')}`, 'warn');
  if (r.choose?.length) await corral.out(`Left as they are, several values for one place: ${r.choose.join(', ')}`, 'warn');
  if (r.describe?.length) await corral.out(`Left as they are, the template gives no place: ${r.describe.join(', ')}`, 'warn');
}

module.exports = {
  groupOf, line, draw, overview, rowsOf,

  /** The repository given; without one, every repository (the vault beside the template, the forge is not read). */
  async check({ repo = '', fresh = '', said = '' } = {}, corral) {
    need(corral);
    const [fleet, envs] = await Promise.all([corral.fleet().then((l) => l.filter((r) => r.cloned && r.enabled !== false).map((r) => r.name)), corral.vault.environments()]);
    if (repo && !fleet.includes(repo)) { await corral.out(`${repo}: not a cloned repository of the fleet.`, 'warn'); repo = ''; }
    const base = { repo, repos: [...fleet].sort((a, b) => a.localeCompare(b)), envs, said: typeof said === 'string' ? said : '' };
    // only what takes time is announced (the passphrase, the forge): what is already read answers at once
    const line = repo ? `reading ${repo}` : 'reading the vault (if it is closed, its passphrase is asked at the top of the window)';
    const slow = setTimeout(() => { corral.show?.({ ...(repo ? draw(base) : overview({ ...base, inventory: null })).view, empty: 'Reading…', line }).catch(() => {}); }, 300);
    try {
      const { template } = await T.readTemplate(corral);
      // the vault first, once: a vault that stays closed is said, never taken for an empty one
      const inventory = await corral.vault.inventory();
      if (!repo) return overview({ ...base, template, inventory });
      const [info, state] = await Promise.all([corral.forge.info(repo).catch(() => null), corral.forge.check(repo, { maxAge: fresh ? 0 : KEPT })]);
      return draw({ ...base, info, state, inventory, keys: T.keysOf(template, repo, envs.map((e) => e.id)) });
    } catch (e) { return repo ? draw({ ...base, failed: `${repo}: ${e.message}` }) : overview({ ...base, inventory: null, failed: e.message }); } finally { clearTimeout(slow); }
  },

  /** The keys the repositories ask for, added to the template, given a place, then declared in the vault, to fill. */
  async scan({ repo = '' } = {}, corral) {
    need(corral);
    const envIds = (await corral.vault.environments()).map((e) => e.id), fleet = (await corral.fleet()).filter((r) => r.cloned && r.enabled !== false);
    const { file, template, exists } = await T.readTemplate(corral);
    const added = T.merge(template, await T.readNeeds(corral, repo ? fleet.filter((r) => r.name === repo) : fleet, envIds), envIds);
    if ((added.length || !exists) && !(await T.writeTemplate(corral, file, template))) return module.exports.check({ repo, said: 'nothing was changed' }, corral);
    for (const name of added) await corral.out(`added to the template: ${name}`, 'ok');
    const now = (await T.readTemplate(corral)).template, scopes = [['shared', now.shared], ...Object.entries(now.repos)];
    if (scopes.some(([, keys]) => Object.values(keys).some((e) => !e.place))) await corral.vault.describe().catch((e) => corral.out(e.message, 'warn'));
    const names = new Set(['shared', ...fleet.map((r) => r.name)]);
    const entries = scopes.filter(([scope]) => names.has(scope) && (!repo || scope === repo || scope === 'shared')).flatMap(([scope, keys]) => Object.entries(keys).filter(([, e]) => !e.optional).map(([key, e]) => ({ scope, key, envs: (e.envs?.length ? e.envs : envIds).filter((x) => envIds.includes(x)), secret: !!e.secret, note: e.note || '', url: e.url || '' })));
    const declared = await corral.vault.declare(entries).catch((e) => { void corral.out(e.message, 'warn'); return { added: [] }; });
    return module.exports.check({ repo, said: added.length || declared.added.length ? `${added.length} added to the template, ${declared.added.length} to fill in the vault` : 'the template already has everything the repositories ask for' }, corral);
  },

  /** The ticked repositories brought to the template, one after the other; Corral confirms each one. */
  async align({ ids = '' }, corral) {
    need(corral);
    const list = String(ids).split(',').filter(Boolean); if (!list.length) throw new Error('Tick at least one repository.');
    let sent = 0, removed = 0;
    for (const repo of list) try {
      const r = await corral.forge.apply(repo, { keys: [], reset: false });
      sent += r.sent.length; removed += r.removed.length;
      await corral.out(`${repo}: ${outcome(r)}`, r.failed?.length ? 'bad' : 'ok');
      await explain(r, corral);
    } catch (e) { await corral.out(`${repo}: ${e.message}`, 'bad'); }
    return module.exports.check({ said: `${sent} sent, ${removed} deleted` }, corral);
  },

  /** The forge brought to the template: everything, the ticked keys, or one. Corral names each change and asks once. */
  async apply({ repo, key = '', ids = '', reset = false }, corral) {
    need(corral);
    const keys = key ? [key] : String(ids).split(',').filter(Boolean);
    if (!repo) throw new Error('Choose a repository first.');
    const r = await corral.forge.apply(repo, { keys, reset: reset === true });
    await explain(r, corral);
    const said = outcome(r);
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

  /** Values typed for one key, or copied inside the vault: written where it has none, an empty field is not touched. */
  async fill({ repo, scope, key, envs = '', secret = '', ...typed }, corral) {
    need(corral);
    const entries = String(envs).split(',').map((env) => { const from = T.parseRef(typed[`from-${env}`]); return { scope: scope || repo, key, env, value: from ? '' : String(typed[`value-${env}`] || '').trim(), ...(from ? { from } : {}), secret: secret === '1' }; }).filter((e) => e.value || e.from);
    if (!NAME.test(key || '') || !entries.length) throw new Error('A key and at least one value.');
    const r = await corral.vault.fill(entries);
    return module.exports.check({ repo, said: `${key}: ${r.set?.length || 0} written into the vault` }, corral);
  },

  /**
   * No value on purpose: one key in the environments said, or the ticked ones wherever the vault has nothing (`on` no: a
   * value is expected again). Written in the vault by Corral; a value already there is kept.
   */
  async undefine({ repo, scope = '', key = '', ids = '', envs = '', secret = '', on = 'yes' }, corral) {
    need(corral);
    if (!corral.vault.undefine) throw new Error('This needs a newer Corral (4.5): update the extension.');
    let entries;
    if (key) entries = String(envs).split(',').filter(Boolean).flatMap((env) => (on === 'no' ? [repo, 'shared'] : [scope || repo]).map((at) => ({ scope: at, key, env, secret: secret === '1' })));
    else {
      const wanted = new Set(String(ids).split(',').filter(Boolean)), { template } = await T.readTemplate(corral), inventory = await corral.vault.inventory(), all = (await corral.vault.environments()).map((e) => e.id);
      entries = T.keysOf(template, repo, all).filter((e) => wanted.has(e.key)).flatMap((e) => e.envs.filter((env) => !T.inVault(inventory, repo, e.key, env) && !T.undefinedIn(inventory, repo, e.key, env)).map((env) => ({ scope: e.scope, key: e.key, env, secret: e.secret })));
    }
    if (!entries.length) return module.exports.check({ repo, said: 'nothing to leave undefined: the vault has every value' }, corral);
    const r = await corral.vault.undefine(entries, { on: on !== 'no' }), n = r?.changed?.length || 0;
    return module.exports.check({ repo, said: n ? `${n} ${on === 'no' ? 'to fill again' : 'left undefined on purpose'}` : 'nothing was changed' }, corral);
  },

  /** The value of one key of the vault, environment by environment, into the ticked lines that have none. */
  async copy({ repo, ids = '', source = '' }, corral) {
    need(corral);
    const [scope, key] = String(source).split('|'), wanted = new Set(String(ids).split(',').filter(Boolean));
    if (!scope || !key) throw new Error('Choose the key to copy from.');
    const { template } = await T.readTemplate(corral), envIds = (await corral.vault.environments()).map((e) => e.id);
    // what is undefined on purpose is not a hole to fill
    const inventory = await corral.vault.inventory();
    const entries = T.keysOf(template, repo, envIds).filter((e) => wanted.has(e.key) && !(e.scope === scope && e.key === key)).flatMap((e) => e.envs.filter((env) => !T.undefinedIn(inventory, repo, e.key, env)).map((env) => ({ scope: e.scope, key: e.key, env, value: '', from: { scope, key, env }, secret: e.secret })));
    if (!entries.length) throw new Error('Tick lines of the template first.');
    const r = await corral.vault.fill(entries);
    return module.exports.check({ repo, said: `${r.set?.length || 0} copied from ${key}${r.missing?.length ? `, ${r.missing.length} without a value to copy` : ''}` }, corral);
  },

  /** Whether a key may stay empty, written in the template. */
  async optional({ repo, scope, key, on = 'yes' }, corral) {
    need(corral);
    const { file, template } = await T.readTemplate(corral), e = (scope === 'shared' ? template.shared : template.repos[scope || repo])?.[key];
    if (!e) throw new Error(`${key}: not in the template.`);
    if (on === 'no') delete e.optional; else e.optional = true;
    const done = await T.writeTemplate(corral, file, template);
    return module.exports.check({ repo, said: done ? `${key}: ${on === 'no' ? 'required' : 'can stay empty'}` : 'nothing was changed' }, corral);
  },

  /** The places a template does not give yet, once. */
  async describe({ repo = '' } = {}, corral) {
    need(corral);
    const r = await corral.vault.describe();
    return module.exports.check({ repo, said: r.described ? `${r.described} keys described: read corral.vault-template.json` : '' }, corral);
  },
};
