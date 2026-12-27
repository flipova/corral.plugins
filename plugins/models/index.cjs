'use strict';
/**
 * The laboratory of the models a repository trains (step `train` of ci/ci.yml, ci/lib/model-train): create a model, set
 * it, number its versions, train it where you want, follow it to the Hub.
 *
 *   the sheet       configs/<name>.yml, every setting of one model (sheet.cjs)
 *   the family      family.json when the project has one: the names of the models, their published versions, their state
 *   the places      a runner, a server of yours, Google Colab, Kaggle, each connected once (places.cjs)
 *
 * Two numberings that never meet. A model has its own, written in its sheet, in the family and in the tags of its page on
 * the Hub. The project (its API, its site) keeps the one of its releases: Git tags, computed by the pipeline. So nothing
 * here writes a Git tag or a version of the project, and the commits are `chore(model): …`, which call for no release.
 *
 * Nothing is read twice for nothing: the sheets come from the disk, what the forge said is kept with its hour and shown
 * at once, then only what may have moved is asked again.
 */
const path = require('node:path');
const sheets = require('./sheet.cjs');
const places = require('./places.cjs');

const { PLACES } = places;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const KEYS_FOR = 10 * 60000, INFO_FOR = 24 * 3600000;
const STATES = { preview: ['preview', 'info'], stable: ['stable', 'ok'], retired: ['retired', 'warn'] };
const need = (repo) => { if (!repo) throw new Error('Choose the repository of the models.'); };
const show = (corral, view) => (corral.show ? corral.show(view).catch(() => false) : false);

// ---- what is on the disk ----------------------------------------------------------------------------------------------
/** The repositories that train models: one look at the pipeline file of each, all at once; only those that name the training are read further. */
async function trained(corral, only) {
  const all = (await corral.fleet()).filter((x) => x.cloned && x.enabled !== false && (!only || x.name === only));
  const found = await Promise.all(all.map(async (r) => {
    if (!/ci\/lib\/model-train\b/.test(await corral.readFile(path.join(r.dir, 'ci', 'ci.yml')).catch(() => ''))) return null;
    const contract = (await corral.ci(r.name).catch(() => null))?.contract;
    const step = contract?.steps?.train || (contract?.tracks || contract?.stages || []).map?.((t) => t.steps?.train).find(Boolean);
    if (!step || step.skip !== undefined) return null;
    const pattern = String(step.with?.sheets || 'configs/{model}.yml');
    const folder = path.posix.dirname(pattern), file = path.posix.basename(pattern), [before, after] = file.split('{model}');
    const listed = async (dir) => (await corral.list(dir).catch(() => [])).map((x) => String(x).split(/[\\/]/).pop());
    const names = after === undefined ? [] : (await listed(path.join(r.dir, folder))).filter((x) => x.startsWith(before) && x.endsWith(after)).map((x) => x.slice(before.length, x.length - after.length)).filter((x) => NAME.test(x)).sort();
    const texts = await Promise.all(names.map((n) => corral.readFile(path.join(r.dir, folder, file.replace('{model}', n))).catch(() => '')));
    return { ...r, folder, file, models: names, sheets: Object.fromEntries(names.map((n, i) => [n, texts[i]])), family: await familyOf(corral, r, listed) };
  }));
  return found.filter(Boolean);
}
/** The family of the project: family.json, at its root or one folder below. { file, data } or null. */
async function familyOf(corral, r, listed) {
  for (const dir of ['', ...(await listed(r.dir)).filter((x) => /^[A-Za-z][\w-]*$/.test(x) && !['node_modules', 'configs', 'scripts', 'tests', 'docs', 'data', 'runs', 'notebooks'].includes(x))]) {
    const file = path.posix.join(dir, 'family.json'), text = await corral.readFile(path.join(r.dir, file)).catch(() => '');
    try { const data = JSON.parse(text); if (data?.models && typeof data.models === 'object') return { file, data }; } catch { /* not this one */ }
  }
  return null;
}
const sheetFile = (r, name) => path.join(r.dir, r.folder, r.file.replace('{model}', name));
const first = (text, key) => sheets.valueOf(text, key);
async function one(corral, repo) {
  need(repo);
  const [r] = await trained(corral, repo);
  if (!r) throw new Error(`${repo} trains no model: the step train of its ci/ci.yml is missing.`);
  return r;
}
async function sheetOf(corral, repo, model) {
  const r = await one(corral, repo);
  if (!r.models.includes(model)) throw new Error('Choose a model.');
  return { r, text: r.sheets[model] };
}
/** Every number a model already has: its sheets and what the family says was published. */
const taken = (r, model) => [...r.models.map((n) => r.sheets[n]).filter((t) => first(t, 'model') === model).map((t) => first(t, 'version')), ...Object.keys(r.family?.data.models[model]?.versions || {})];

// ---- what the forge says, kept ----------------------------------------------------------------------------------------
const RUN = { success: ['trained', 'ok'], failure: ['failed', 'bad'], cancelled: ['cancelled', 'warn'], timed_out: ['out of time', 'bad'] };
const known = async (corral) => (await corral.storage.get('forge')) || {};
async function remember(corral, repo, values) {
  const all = await known(corral);
  all[repo] = { ...all[repo], ...values };
  await corral.storage.set('forge', all);
  return all[repo];
}
/** The last training of each model, read in the names of the runs: « train · volte-1.0 · colab ». */
async function runsOf(corral, repo) {
  const list = (await corral.forge.call(repo, '/actions/runs?event=workflow_dispatch&per_page=50')).workflow_runs || [];
  const last = {};
  for (const r of list) {
    const m = /^train · (\S+) · (\w+)/.exec(r.display_title || r.name || '');
    if (m && !last[m[1]]) last[m[1]] = { where: m[2], url: r.html_url, date: (r.created_at || '').slice(0, 10), state: r.status === 'completed' ? RUN[r.conclusion] || [r.conclusion || 'ended', 'info'] : ['training…', 'info'] };
  }
  return last;
}
/** Asks the forge for what may have moved: the runs each time, the names of the keys and its address when they are old. */
async function refresh(corral, repo, kept = {}, { fresh = false, onPart = () => {} } = {}) {
  const now = Date.now(), jobs = [], failed = [];
  const part = (name, work) => jobs.push(work.then(async (v) => { Object.assign(kept, v); await onPart(); }, (e) => failed.push(`${repo}: ${name}: ${e.message}`)));
  part('trainings', runsOf(corral, repo).then((runs) => ({ runs })));
  if (fresh || !kept.keys || now - (kept.keysAt || 0) > KEYS_FOR) part('keys', corral.forge.keys(repo, { maxAge: fresh ? 0 : KEYS_FOR / 1000 }).then((k) => ({ keys: [...new Set((k?.keys || []).map((x) => x.key))], keysAt: now })));
  if (fresh || !kept.info || now - (kept.infoAt || 0) > INFO_FOR) part('forge', corral.forge.info(repo).then((i) => ({ info: { web: i.web, kind: i.kind }, infoAt: now })));
  await Promise.all(jobs);
  await remember(corral, repo, kept);
  return failed;
}
/** Which places are ready, from what is kept; read once when nothing is. */
async function readyOf(corral, repo) {
  const all = await known(corral), kept = all[repo] || {};
  if (!kept.keys) await refresh(corral, repo, kept);
  return { keys: kept.keys || [], ready: places.readyOf(kept.keys || []), hub: (kept.keys || []).includes('HF_TOKEN') };
}

// ---- the Hub ----------------------------------------------------------------------------------------------------------
/** A base model on Hugging Face: its exact revision, its licence, its size, what it reads. */
async function base(corral, id) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(id)) throw new Error('A base: owner/name, as on huggingface.co.');
  let m;
  try { m = await corral.fetchJson(`https://huggingface.co/api/models/${id}`); } catch (e) { throw new Error(/40[134]/.test(e.message) ? `${id} is not on Hugging Face, or is not open to everyone.` : `Hugging Face: ${e.message}`); }
  const size = Number(m.safetensors?.total) || 0, license = m.cardData?.license || (m.tags || []).find((t) => t.startsWith('license:'))?.slice(8) || '';
  return { id: m.id || id, revision: m.sha || 'main', license, size, reads: m.pipeline_tag || '', gated: !!m.gated };
}
/** A base that reads pictures too. */
const sees = (b) => /^(image-text-to-text|any-to-any)$/.test(b.reads);
const billions = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} billion` : `${Math.round(n / 1e6)} million`);
/** What a base asks of the machine, in one line. Two bytes per value, and half as much again for lora and its activations. */
const weight = (b) => (b.size ? `${billions(b.size)} values: about ${Math.max(1, Math.ceil(b.size * 3 / 1e9))} GB of memory on the graphics card to learn with lora` : 'size unknown');

// ---- the screens ------------------------------------------------------------------------------------------------------
const navigation = (repo, active) => [['models', 'Models', 'sparkles'], ['versions', 'Versions', 'tag'], ['machines', 'Machines', 'server']]
  .map(([command, label, icon]) => ({ label, icon, command, navigation: true, active: command === active, args: repo ? { repo } : {} }));
const scope = (repo, repos) => repo || (repos.length === 1 ? repos[0].name : '');

/** The models: one line per sheet. */
function modelsView(repos, kept, repo, problems = [], notice = '') {
  const rows = [], own = scope(repo, repos), said = [...problems];
  for (const r of repos) {
    const k = kept[r.name] || {}, ready = places.readyOf(k.keys || []);
    if (k.keys && !k.keys.includes('HF_TOKEN')) said.push(`${r.name}: HF_TOKEN is not on the forge: a model can be trained, not published.`);
    if (!r.models.length) said.push(`${r.name}: no sheet in ${r.folder}/ (${r.file}).`);
    for (const name of r.models) {
      const text = r.sheets[name], last = k.runs?.[name], version = first(text, 'version'), model = first(text, 'model'), args = { repo: r.name, model: name };
      const published = r.family?.data.models[model]?.versions?.[version], numbered = sheets.VERSION.test(version) && !!model;
      const web = k.info && `${k.info.web}/${k.info.kind === 'gitlab' ? '-/' : ''}${['gitea', 'forgejo'].includes(k.info.kind) ? 'src/branch' : 'blob'}/main/${r.folder}/${r.file.replace('{model}', name)}`;
      rows.push({
        id: `${r.name}|${name}`, tone: last ? last.state[1] : 'info', url: last?.url || web || undefined, urlTitle: last?.url ? 'The run on the forge' : 'The sheet on the forge',
        cells: {
          model: { text: name, mono: true, sub: r.name }, base: { text: first(text, 'base') || '·', sub: first(text, 'method.kind') },
          version: { text: version || '·', sub: published ? `on the Hub, ${STATES[published.state]?.[0] || published.state}` : version ? 'not published' : '' },
          last: last ? { text: last.state[0], tone: last.state[1], sub: `${PLACES[last.where]?.label || last.where} · ${last.date}` } : k.runs ? 'never' : '…',
        },
        actions: [
          { label: 'Train', text: true, icon: 'play', command: 'train', args,
            confirm: `${name} · ${r.name}. The checks first, then the training, by the pipeline. Its answers are in the summary of the run, to be read before anyone uses the model.`,
            fields: [
              { id: 'where', label: 'Where', type: 'select', value: ['colab', 'server', 'kaggle'].find((x) => ready[x]) || 'runner', options: Object.entries(PLACES).map(([value, p]) => ({ value, label: p.label + (ready[value] ? '' : ' (to connect first)') })) },
              { id: 'publish', label: 'Then', type: 'select', value: 'no', options: [{ value: 'no', label: 'show the measures only' }, { value: 'private', label: 'publish it, private' }, { value: 'public', label: 'publish it, open to everyone' }] },
              { id: 'minutes', label: 'Minutes of learning (empty: all of it)', type: 'text' },
            ] },
          { label: 'Settings', icon: 'tools', command: 'settings', args },
          ...(numbered ? [{ label: 'New version', icon: 'tag', command: 'version', args, confirm: `${model} ${version}. What changed decides the number. The release of the project is another thing: it is not touched.`,
            fields: [
              { id: 'kind', label: 'What changes', type: 'select', value: published ? 'settings' : 'fix', options: [
                { value: 'fix', label: `a correction: ${sheets.following(version, 'fix', taken(r, model))} (same sheet)` },
                { value: 'settings', label: `other data or settings: ${sheets.following(version, 'settings', taken(r, model))}` },
                { value: 'base', label: `another base, or other tasks: ${sheets.following(version, 'base', taken(r, model))}` }] },
              { id: 'base', label: 'Another base (Hugging Face, owner/name), if it changes', type: 'text', placeholder: first(text, 'base') },
            ] }] : []),
        ],
      });
    }
  }
  const starts = repos.filter((r) => !own || r.name === own).flatMap((r) => r.models.filter((n) => first(r.sheets[n], 'model')).map((n) => ({ value: n, label: n })));
  return {
    kind: 'table', title: 'Models', viewKey: 'models', icon: 'sparkles', repo: own,
    notes: [notice || `${rows.length} model(s)`], columns: [{ id: 'model', label: 'Model' }, { id: 'version', label: 'Version' }, { id: 'base', label: 'Starts from' }, { id: 'last', label: 'Last training', state: true }],
    rows, problems: said,
    empty: 'No repository trains a model: add ci/lib/model-train to its pipeline (step train), and a sheet per model.',
    actions: [...navigation(own, 'models'),
      ...(own && starts.length ? [{ label: 'New model', icon: 'plus', command: 'new', args: { repo: own }, confirm: 'A sheet complete from the start, with the settings of the one you choose. The base is checked on Hugging Face: its revision is fixed, its licence is written.',
        fields: [{ id: 'name', label: 'Name (lowercase letters)', type: 'text', required: true, pattern: '^[a-z]{2,30}$', patternHint: 'lowercase letters only' }, { id: 'about', label: 'What it is for, in a sentence', type: 'text', required: true }, { id: 'from', label: 'Settings of', type: 'select', value: starts[0].value, options: starts }, { id: 'base', label: 'Base on Hugging Face (owner/name)', type: 'text', placeholder: 'Qwen/Qwen3-1.7B', required: true }] },
      { label: 'Send', icon: 'upload', command: 'send', args: { repo: own }, title: 'The changed sheets, on a branch of the forge: a training reads what is there' }] : []),
      { label: 'Read again', icon: 'refresh', command: 'models', args: { ...(repo ? { repo } : {}), fresh: 'yes' } }],
    foot: 'Train starts the pipeline: the checks, then the learning where you choose. A sheet changed here is sent first (Send), on a branch: the training uses it at once, main gets it by a pull request. The number of a model lives in its sheet, in family.json and on the Hub; the releases of the project have their own, in the tags of Git: neither moves the other.',
  };
}

module.exports = {
  trained, first, familyOf, base,

  /** The models: shown at once from the disk and from what is known, then completed. */
  async models({ repo = '', fresh = '', notice = '' } = {}, corral) {
    const [repos, kept] = await Promise.all([trained(corral, repo), known(corral)]);
    const draw = (problems = []) => modelsView(repos, kept, repo, problems, notice);
    await show(corral, draw());
    const failed = (await Promise.all(repos.map((r) => refresh(corral, r.name, (kept[r.name] ||= {}), { fresh: !!fresh, onPart: () => show(corral, draw()) })))).flat();
    return { view: draw(failed) };
  },

  /** Every published version of every model, beside each other. */
  async versions({ repo = '' } = {}, corral) {
    const repos = await trained(corral, repo), rows = [], own = scope(repo, repos), measured = new Set();
    for (const r of repos) for (const [name, m] of Object.entries(r.family?.data.models || {})) for (const [version, v] of Object.entries(m.versions || {})) for (const [k, x] of Object.entries(v.measures || {})) if (typeof x === 'number' && measured.size < 4) measured.add(k);
    for (const r of repos) for (const [name, m] of Object.entries(r.family?.data.models || {})) {
      const all = Object.entries(m.versions || {}).sort(([a], [b]) => sheets.compare(b, a));
      if (!all.length) rows.push({ id: `${r.name}|${name}`, facets: { model: m.title || name }, cells: { version: { text: 'none yet', sub: m.about || '' }, state: { text: 'to train', tone: 'info' } }, actions: [] });
      for (const [version, v] of all) rows.push({
        id: `${r.name}|${name}|${version}`, facets: { model: m.title || name }, url: v.hub ? `https://huggingface.co/${v.hub}/tree/v${version}` : undefined, urlTitle: 'This version on the Hub',
        cells: { version: { text: version, mono: true, sub: `${v.hub || ''} · ${v.date || ''}` }, state: { text: STATES[v.state]?.[0] || v.state, tone: STATES[v.state]?.[1] || '' }, ...Object.fromEntries([...measured].map((k) => [k, typeof v.measures?.[k] === 'number' ? (v.measures[k] <= 1 ? `${Math.round(v.measures[k] * 100)} %` : String(v.measures[k])) : '·'])) },
        actions: Object.keys(STATES).filter((s) => s !== v.state && s !== 'preview').map((state) => ({ label: state === 'stable' ? 'Say it is stable' : 'Retire', text: true, icon: state === 'stable' ? 'check' : 'x', command: 'state', args: { repo: r.name, model: name, version, state }, confirm: state === 'stable' ? `${m.title || name} ${version}: read by the team, good to use.` : `${m.title || name} ${version} stays on the Hub for those who use it; it is no longer the one to choose.` })),
      });
    }
    return { view: { kind: 'table', title: 'Models', viewKey: 'versions', icon: 'tag', repo: own, group: 'model', notes: [`${rows.filter((x) => x.cells.version.mono).length} version(s) published`],
      columns: [{ id: 'version', label: 'Version' }, { id: 'state', label: 'State', state: true }, ...[...measured].map((k) => ({ id: k, label: k[0].toUpperCase() + k.slice(1) }))], rows,
      problems: repos.filter((r) => !r.family).map((r) => `${r.name}: no family.json: its published versions are only on the Hub.`),
      empty: 'No model is published yet.', actions: navigation(own, 'versions'),
      foot: 'The versions of the models, not those of the project. A published version never changes: a correction is a new number (1.0.0 → 1.0.1) and a new tag on the same page of the Hub; other data or settings (1.1.0) and another base (2.0.0) have a page of their own. No Git tag is made for them: those belong to the releases of the project.' } };
  },

  /** Where to train, and what is connected. */
  async machines({ repo = '', fresh = '' } = {}, corral) {
    const repos = await trained(corral, repo), own = scope(repo, repos), kept = await known(corral);
    if (!own) return { view: { kind: 'table', title: 'Models', viewKey: 'machines', icon: 'server', columns: [{ id: 'name', label: 'Repository' }], rows: repos.map((r) => ({ id: r.name, cells: { name: r.name }, actions: [{ label: 'Open', text: true, icon: 'server', command: 'machines', args: { repo: r.name } }] })), empty: 'No repository trains a model.', actions: navigation(own, 'machines') } };
    const k = (kept[own] ||= {}), draw = (problems = []) => {
      const ready = places.readyOf(k.keys || []), forms = {
        colab: {}, server: { confirm: 'A key is made for the trainings alone. A terminal opens to put it on the server: its password is asked there, and only there.', fields: [{ id: 'host', label: 'user@machine', type: 'text', placeholder: 'ml@192.0.2.10', required: true }, { id: 'port', label: 'Port of SSH', type: 'text', value: '22' }] },
        kaggle: { confirm: 'kaggle.com, Settings, API, Generate New Token.', fields: [{ id: 'user', label: 'User name on Kaggle', type: 'text', required: true }, { id: 'token', label: 'API token', type: 'password', required: true }] } };
      return { kind: 'table', title: 'Models', viewKey: 'machines', icon: 'server', repo: own, problems, columns: [{ id: 'place', label: 'Place', width: 5 }, { id: 'state', label: 'State', state: true, width: 2 }],
        rows: Object.entries(PLACES).map(([id, p]) => ({ id, cells: { place: { text: p.label[0].toUpperCase() + p.label.slice(1), sub: p.about }, state: !p.connect ? { text: 'always there', tone: 'ok' } : !k.keys ? '…' : ready[id] ? { text: 'connected', tone: 'ok' } : { text: 'to connect', tone: 'info' } },
          actions: p.connect ? [{ label: ready[id] ? 'Reconnect' : 'Connect', text: true, icon: 'link', command: p.connect, args: { repo: own }, ...forms[id] }] : [] })),
        actions: [...navigation(own, 'machines'), { label: 'Read again', icon: 'refresh', command: 'machines', args: { repo: own, fresh: 'yes' } }],
        foot: 'The connections are in the vault (prod, this repository) and on the forge. No secret leaves the runner: the other machines get the committed files only, and the runner publishes the model.' };
    };
    if (k.keys && !fresh && Date.now() - (k.keysAt || 0) < KEYS_FOR) return { view: draw() };
    await show(corral, draw());
    return { view: draw(await refresh(corral, own, k, { fresh: !!fresh })) };
  },

  /** Every setting of a model, with what it does. */
  async settings({ repo, model }, corral) {
    const { r, text } = await sheetOf(corral, repo, model), all = sheets.settings(text), args = { repo, model };
    const quick = ['learning.epochs', 'learning.learning_rate', 'learning.batch_size', 'method.rank', 'grow.layers', 'memory.max_length', 'data.cards', 'data.pictures', 'measure.rows'].map((p) => all.find((s) => s.path === p)).filter(Boolean);
    return { view: { kind: 'table', title: 'Models', viewKey: `settings:${model}`, icon: 'tools', repo, group: 'section', notes: [model, `${all.length} settings`],
      columns: [{ id: 'key', label: 'Setting', width: 4 }, { id: 'value', label: 'Value', mono: true, width: 3 }, { id: 'help', label: 'What it does', width: 8 }],
      rows: all.map((s) => ({ id: s.path, facets: { section: s.section || 'model' }, cells: { key: { text: s.key, mono: true }, value: s.value || '·', help: s.help.length > 420 ? `${s.help.slice(0, 420)}…` : s.help },
        actions: ['model', 'version'].includes(s.path) ? [] : [{ label: 'Change', icon: 'edit', command: 'set', args: { ...args, path: s.path }, confirm: s.help || s.about || s.path, fields: [{ id: 'value', label: s.path, type: 'text', value: s.value }] }] })),
      actions: [...navigation(repo, 'models'),
        ...(quick.length ? [{ label: 'Tune', icon: 'tools', command: 'set', args, confirm: 'The settings that change a training the most.', fields: quick.map((s) => ({ id: `p:${s.path}`, label: s.path, hint: s.help, type: 'text', value: s.value })) }] : []),
        { label: 'Send', icon: 'upload', command: 'send', args: { repo }, title: 'The changed sheets, on a branch of the forge: a training reads what is there' }],
      foot: `${r.folder}/${r.file.replace('{model}', model)}. The file keeps its comments and its order; Corral shows each writing before it is done. A published model does not change: make a new version first.` } };
  },

  async set({ repo, model, path: at, value, ...more }, corral) {
    const { r, text } = await sheetOf(corral, repo, model);
    const asked = at ? { [at]: value ?? '' } : Object.fromEntries(Object.entries(more).filter(([k]) => k.startsWith('p:')).map(([k, v]) => [k.slice(2), v]));
    const values = Object.fromEntries(Object.entries(asked).filter(([k, v]) => sheets.valueOf(text, k) !== String(v).trim()));
    if (values.model !== undefined || values.version !== undefined) throw new Error('The name and the number change with New version.');
    const published = r.family?.data.models[first(text, 'model')]?.versions?.[first(text, 'version')];
    if (published && Object.keys(values).length) throw new Error(`${first(text, 'model')} ${first(text, 'version')} is published: it does not change any more. New version, then set that one.`);
    if (values.base) { const b = await base(corral, values.base); if (sheets.settings(text).some((s) => s.path === 'base_revision')) values.base_revision = b.revision; if (b.license && sheets.settings(text).some((s) => s.path === 'base_license')) values.base_license = b.license; await corral.out(`${b.id}: ${weight(b)}`, 'info'); }
    if (Object.keys(values).length) { if (await corral.writeFile(sheetFile(r, model), sheets.change(text, values)) === false) await corral.out('Nothing written.', 'dim'); }
    return module.exports.settings({ repo, model }, corral);
  },

  /** A new model: a complete sheet from another one, and its name in the family. */
  async new({ repo, name = '', about = '', from = '', base: id = '' }, corral) {
    const { r, text } = await sheetOf(corral, repo, from);
    if (!/^[a-z]{2,30}$/.test(name)) throw new Error('A name in lowercase letters.');
    if (r.models.includes(`${name}-1.0`) || r.family?.data.models[name]?.versions && Object.keys(r.family.data.models[name].versions).length) throw new Error(`${name} exists: use New version.`);
    const b = await base(corral, id.trim());
    if (b.gated) await corral.out(`${b.id} asks to accept its terms on Hugging Face, with the account of HF_TOKEN.`, 'warn');
    const has = new Set(sheets.settings(text).map((s) => s.path)), values = { model: name, version: '1.0.0', base: b.id, base_revision: b.revision, base_license: b.license || 'unknown' };
    // what was tied to the first model does not follow
    if (has.has('grow.layers')) values['grow.layers'] = '0';
    if (has.has('data.pictures')) values['data.pictures'] = sees(b) ? '0.3' : '0';
    const file = sheetFile(r, `${name}-1.0`), title = name[0].toUpperCase() + name.slice(1);
    const fresh = sheets.change(text, Object.fromEntries(Object.entries(values).filter(([k]) => has.has(k)))).replaceAll(from, `${name}-1.0`).replace(/^#[^\n]*\n#[^\n]*\n/, (head) => (/fiche|sheet/i.test(head) ? `# ${title} 1.0 : ${/fiche/i.test(head) ? 'la fiche complète.' : 'its complete sheet.'}\n# ${about.trim()}\n` : head));
    if (await corral.writeFile(file, fresh) === false) return module.exports.models({ repo }, corral);
    if (r.family && !r.family.data.models[name]) {
      const data = structuredClone(r.family.data), ranks = Object.values(data.models).map((m) => Number(m.rank) || 0);
      data.models[name] = { rank: Math.max(0, ...ranks) + 1, title, about: about.trim(), base: b.id, versions: {}, base_revision: b.revision, ...(sees(b) ? { sees: true } : {}) };
      if (await corral.writeFile(path.join(r.dir, r.family.file), JSON.stringify(data, null, 2) + '\n') === false) await corral.out(`${r.family.file} was not changed: the project does not know ${name} yet.`, 'warn');
    }
    return module.exports.models({ repo, notice: `${name}-1.0 is written on this computer. ${b.id}: ${sees(b) ? 'reads pictures, ' : ''}${weight(b)}${b.license ? `, licence ${b.license}` : ', licence unknown: read its page'}. Next: Settings, then Send, then Train.` }, corral);
  },

  /** The next version of a model, numbered by what changed. */
  async version({ repo, model, kind = '', base: id = '' }, corral) {
    const { r, text } = await sheetOf(corral, repo, model), name = first(text, 'model'), now = first(text, 'version');
    const next = sheets.following(now, kind, taken(r, name)), values = { version: next }, has = new Set(sheets.settings(text).map((s) => s.path));
    if (id.trim() && kind !== 'base') throw new Error('Another base is a new generation: choose « another base ».');
    if (id.trim()) { const b = await base(corral, id.trim()); for (const [k, v] of Object.entries({ base: b.id, base_revision: b.revision, base_license: b.license || 'unknown' })) if (has.has(k)) values[k] = v; await corral.out(`${b.id}: ${weight(b)}`, 'info'); }
    const own = model === `${name}-${sheets.line(now)}`, to = own ? `${name}-${sheets.line(next)}` : model;
    if (to !== model && r.models.includes(to)) throw new Error(`${to} has its sheet already.`);
    const changed = sheets.change(text, values);
    const done = await corral.writeFile(sheetFile(r, to), to === model ? changed : changed.replaceAll(model, to).replace(`${sheets.line(now)} :`, `${sheets.line(next)} :`));
    return module.exports.models({ repo, notice: done === false ? '' : `${name} ${next} is written on this computer (${to}). ${kind === 'fix' ? '' : 'Change what must be in Settings. '}Then Send, then Train.` }, corral);
  },

  /** The state of a published version, in the family. */
  async state({ repo, model, version, state }, corral) {
    const r = await one(corral, repo), v = r.family?.data.models[model]?.versions?.[version];
    if (!v || !STATES[state]) throw new Error('This version is not in family.json.');
    const data = structuredClone(r.family.data); data.models[model].versions[version].state = state;
    await corral.writeFile(path.join(r.dir, r.family.file), JSON.stringify(data, null, 2) + '\n');
    return module.exports.versions({ repo }, corral);
  },

  /**
   * The changed sheets and the family, committed alone and sent on a branch: `model/<name>` from the default branch, the
   * current one otherwise. Whatever else is being changed in the repository stays as it is.
   */
  async send({ repo }, corral) {
    const r = await one(corral, repo);
    const git = async (args, { quiet = false } = {}) => { const x = await corral.exec('git', args, { cwd: r.dir, timeout: 120000 }); if (x.code !== 0 && !quiet) throw new Error((x.stderr || x.stdout || 'git failed').trim().split('\n').pop()); return x.code === 0 ? x.stdout : ''; };
    const files = (await git(['status', '--porcelain', '--untracked-files=all', '--', r.folder, ...(r.family ? [r.family.file] : [])])).split('\n').filter(Boolean).map((l) => l.slice(3).replace(/^"|"$/g, ''));
    const main = await defaultBranch(corral, r), now = (await git(['branch', '--show-current'])).trim();
    if (!now) throw new Error(`${repo} is on no branch: choose one first.`);
    const ahead = now !== main && (await git(['rev-list', '--count', `origin/${now}..HEAD`], { quiet: true })).trim() !== '0';
    if (!files.length && !ahead) return module.exports.models({ repo, notice: 'Nothing to send: the sheets are as on the forge.' }, corral);
    const sheet = r.models.find((n) => files.some((f) => f.endsWith(`/${r.file.replace('{model}', n)}`))), text = r.sheets[sheet] || '';
    const what = sheet && first(text, 'model') ? `${first(text, 'model')} ${first(text, 'version')}` : 'the family', branch = now === main ? `model/${sheet || 'family'}` : now;
    if (!await corral.confirm(`Send ${what}?`, `${files.join('\n') || 'commits already made'}\n\nOn the branch ${branch}${now === main ? ', made now: this repository goes to it' : ''}. Nothing else is committed.`)) return module.exports.models({ repo }, corral);
    if (branch !== now) await git(['switch', '-c', branch]).catch(async (e) => { if (!/exist/.test(e.message)) throw e; await git(['switch', branch]); });
    if (files.length) { await git(['add', '--', ...files]); await git(['commit', '-m', `chore(model): ${what}`, '--', ...files]); }
    await git(['push', '-u', 'origin', branch]);
    const info = (await known(corral))[repo]?.info, enc = encodeURIComponent(branch);
    if (info?.web) await corral.offerLink(info.kind === 'gitlab' ? `${info.web}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${enc}` : `${info.web}/compare/${main}...${enc}${info.kind === 'github' ? '?expand=1' : ''}`, `${branch}: its pull request, when the model is good`);
    return { ...(await module.exports.models({ repo, notice: `${what} is on ${branch}: Train uses it.` }, corral)), refresh: r.dir };
  },

  /** Starts the pipeline with the name of the model: the checks, then the job `train`. */
  async train({ repo, model, where = 'runner', publish = 'no', minutes = '' }, corral) {
    need(repo);
    if (!NAME.test(model || '')) throw new Error('Choose a model.');
    if (!PLACES[where] || !['no', 'private', 'public'].includes(publish)) throw new Error('Where, and what then?');
    if (minutes && !/^\d{1,5}$/.test(String(minutes).trim())) throw new Error('Minutes: a whole number.');
    const [{ ready, hub, keys }, { r, text }] = await Promise.all([readyOf(corral, repo), sheetOf(corral, repo, model)]);
    if (keys.length && !ready[where]) throw new Error(`${PLACES[where].label} is not connected yet: Machines, Connect.`);
    if (keys.length && publish !== 'no' && !hub) throw new Error('HF_TOKEN is not on the forge: put the token of Hugging Face in the vault, then Publish.');
    if (publish !== 'no' && r.family?.data.models[first(text, 'model')]?.versions?.[first(text, 'version')]) throw new Error(`${first(text, 'model')} ${first(text, 'version')} is published already, and never replaced: New version first.`);
    const ref = await refOf(corral, r, model);
    await corral.forge.call(repo, '/actions/workflows/release.yml/dispatches', { method: 'POST', body: { ref, inputs: { release: 'checks only', train: model, where, publish, minutes: String(minutes).trim() } } }).catch((e) => {
      throw new Error(/422|unexpected inputs/i.test(e.message) ? `${repo}: its pipeline does not know the trainings yet: Pipelines, Regenerate, then merge.` : e.message);
    });
    await corral.out(`${model}: started on ${PLACES[where].label}, from ${ref}`, 'ok');
    // the forge lists a run a moment after it starts: said here at once, nothing is read again
    const kept = await known(corral);
    (kept[repo] ||= {}).runs = { ...kept[repo].runs, [model]: { where, date: new Date().toISOString().slice(0, 10), state: ['starting…', 'info'] } };
    await corral.storage.set('forge', kept);
    return { view: modelsView([r], kept, repo) };
  },

  'connect-colab': async ({ repo }, corral) => connected(corral, repo, () => places.colab(corral, repo)),
  'connect-kaggle': async ({ repo, ...given }, corral) => connected(corral, repo, () => places.kaggle(corral, repo, given)),
  'connect-server': async ({ repo, ...given }, corral) => connected(corral, repo, () => places.server(corral, repo, given)),
};

/** What was just sent is known: added to what is kept, the forge is not read again for it. */
async function connected(corral, repo, connect) {
  need(repo);
  const sent = await connect(), kept = (await known(corral))[repo] || {};
  if (sent.length && kept.keys) await remember(corral, repo, { keys: [...new Set([...kept.keys, ...sent])] });
  return module.exports.machines({ repo }, corral);
}

async function defaultBranch(corral, r) {
  const x = await corral.exec('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: r.dir });
  return x.stdout.trim().replace(/^origin\//, '') || (await corral.forge.call(r.name, '/').catch(() => null))?.default_branch || 'main';
}
/**
 * The branch a training reads: the default one when it has this very sheet, the current one when the sheet was sent
 * there. A sheet that is only on this computer is said, never trained from an older copy in silence.
 */
async function refOf(corral, r, model) {
  const git = (...args) => corral.exec('git', args, { cwd: r.dir }), file = path.posix.join(r.folder, r.file.replace('{model}', model)), main = await defaultBranch(corral, r);
  const files = [file, ...(r.family ? [r.family.file] : [])];
  const same = async (branch) => (await git('cat-file', '-e', `origin/${branch}:${file}`)).code === 0 && (await git('diff', '--quiet', `origin/${branch}`, '--', ...files)).code === 0;
  if (await same(main)) return main;
  const now = (await git('branch', '--show-current')).stdout.trim();
  if (now && now !== main && await same(now)) return now;
  throw new Error(`${model}: its sheet on this computer is not the one on the forge. Send it first (button Send).`);
}
